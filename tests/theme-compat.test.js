/** @jest-environment jsdom */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    BUILTIN_THEME_STYLE_ID,
    CUSTOM_STYLE_ID,
    RETIRED_THEME_PREFERENCE_KEYS,
    THEME_OVERRIDES_STYLE_ID,
    buildThemeDraftStoragePayload,
    createThemeManager,
    extractThemeBaseScalars,
    parseThemeDraftStoragePayload,
    reconcileThemeDraft,
    sanitizeImportedTheme,
    stripInternalThemeFieldsClient,
} from '../public/scripts/theme-manager.js';
import {
    listThemeDirectory,
    loadAllThemeDocuments,
    readThemeDocument,
} from '../public/scripts/named-resource-read.js';
import { loadSettingsEnvelope } from '../public/scripts/settings-resource-read.js';
import { resetResourceReads } from '../public/scripts/resource-read.js';
import { buildGroupedSettingsStructure } from '../public/scripts/util/resource-fields.js';

function createJsonResponse(body, { status = 200, etag = '' } = {}) {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (etag) headers.set('etag', etag);
    const payload = JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers,
        json: async () => body,
        text: async () => payload,
    };
}

describe('Theme backward compatibility: sparse import, drafts, coexistence & resource reads', () => {
    const origFetch = globalThis.fetch;

    beforeEach(() => {
        document.head.innerHTML = '';
        resetResourceReads();
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetResourceReads();
        document.head.innerHTML = '';
    });

    test('sanitizeImportedTheme sparsely preserves community themes without baking Lens fields and strips internal metadata', () => {
        const imported = sanitizeImportedTheme({
            name: '  Minimal Community  ',
            main_text_color: 'rgba(240, 240, 240, 1)',
            custom_css: '.mes { color: #eee; }',
            author: 'community-dev',
            theme_meta: { version: 2 },
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
            _summary: true,
            source: 'builtin',
        });

        expect(imported).toEqual({
            name: 'Minimal Community',
            main_text_color: 'rgba(240, 240, 240, 1)',
            custom_css: '.mes { color: #eee; }',
            author: 'community-dev',
            theme_meta: { version: 2 },
        });

        // No Lens fields baked in
        expect(imported.chat_display).toBeUndefined();
        expect(imported.avatar_style).toBeUndefined();
        expect(imported.chat_tint_color).toBeUndefined();
        expect(imported.noShadows).toBeUndefined();
        expect(imported.font_scale).toBeUndefined();
        expect(imported.reduced_motion).toBeUndefined();

        // Supports explicit renamed import (e.g. re-importing exported built-in Lens as Lens (Imported))
        const renamed = sanitizeImportedTheme({ name: 'Lens', custom_css: 'body{}' }, 'Lens (Imported)');
        expect(renamed.name).toBe('Lens (Imported)');
        expect(renamed.custom_css).toBe('body{}');

        // Strips invalid palettes without dropping valid fields
        const cleaned = sanitizeImportedTheme({
            name: 'OddMeta',
            palettes: { items: [{ id: 'only-one', label: 'One' }] },
        });
        expect(cleaned).toEqual({ name: 'OddMeta' });

        expect(stripInternalThemeFieldsClient({
            name: 'X',
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
            _summary: true,
            source: 'builtin',
        })).toEqual({ name: 'X' });

        // Strips all 22 retired global personal preference fields from legacy 37-field SillyTavern theme imports
        const legacy37Payload = {
            name: 'Legacy 37 Theme',
            main_text_color: 'rgba(210, 215, 225, 1)',
            blur_strength: 6,
            noShadows: true,
            chat_display: 1,
            avatar_style: 2,
            custom_css: 'body { color: #d2d7e1; }',
            ...Object.fromEntries(RETIRED_THEME_PREFERENCE_KEYS.map((k, idx) => [k, idx % 2 === 0])),
        };
        const sanitizedLegacy = sanitizeImportedTheme(legacy37Payload);
        for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
            expect(sanitizedLegacy[retiredKey]).toBeUndefined();
        }
        expect(sanitizedLegacy).toEqual({
            name: 'Legacy 37 Theme',
            main_text_color: 'rgba(210, 215, 225, 1)',
            blur_strength: 6,
            noShadows: true,
            chat_display: 1,
            avatar_style: 2,
            custom_css: 'body { color: #d2d7e1; }',
        });

        expect(() => sanitizeImportedTheme(null)).toThrow('Theme must be a JSON object');
        expect(() => sanitizeImportedTheme({ name: '   ' })).toThrow('Missing name');
    });

    test('reconcileThemeDraft reconciles sparse orthogonal drafts, merges cross-device CSS/scalar updates, and isolates conflict dimensions', () => {
        const hashFn = (s) => `h:${s.length}:${s}`;
        const serverScalars = {
            main_text_color: 'rgba(220, 220, 210, 1)',
            blur_strength: 8,
            noShadows: true,
        };
        const normalizedBaseJson = JSON.stringify(extractThemeBaseScalars(serverScalars));

        expect(parseThemeDraftStoragePayload(null)).toBeNull();
        expect(parseThemeDraftStoragePayload('{bad')).toBeNull();
        expect(parseThemeDraftStoragePayload({ baseHash: 'only-hash' })).toBeNull();
        expect(parseThemeDraftStoragePayload({ draftScalars: { blur_strength: 12 } })).toBeNull();

        expect(reconcileThemeDraft({
            savedDraft: null,
            serverCss: 'body { color: red; }',
            serverScalars,
            hashFn,
        })).toEqual({ status: 'none', css: 'body { color: red; }', scalars: {} });

        // CSS-only draft: identical to server clears, matching baseHash restores, mismatched baseHash conflicts
        expect(reconcileThemeDraft({
            savedDraft: { baseHash: hashFn('old'), draftCss: 'body { color: red; }' },
            serverCss: 'body { color: red; }',
            serverScalars,
            hashFn,
        })).toEqual({ status: 'clear', css: 'body { color: red; }', scalars: {} });

        expect(reconcileThemeDraft({
            savedDraft: { baseHash: hashFn('body { color: red; }'), draftCss: 'body { color: blue; }' },
            serverCss: 'body { color: red; }',
            serverScalars,
            hashFn,
        })).toEqual({
            status: 'draft',
            css: 'body { color: blue; }',
            scalars: {},
            draftCss: 'body { color: blue; }',
            baseHash: hashFn('body { color: red; }'),
        });

        expect(reconcileThemeDraft({
            savedDraft: { baseHash: hashFn('body { color: red; }'), draftCss: 'body { color: blue; }' },
            serverCss: 'body { color: green; }',
            serverScalars,
            hashFn,
        })).toEqual({
            status: 'conflict',
            css: 'body { color: green; }',
            scalars: {},
            draftCss: 'body { color: blue; }',
            baseHash: hashFn('body { color: green; }'),
        });

        // 1. Orthogonal merge A: local only edits skin scalars, remote updates Custom CSS -> auto-merges without conflict and keeps remote v2 CSS
        let storedPayload = null;
        const managerA = createThemeManager({
            invalidateReads: jest.fn(),
            onThemeDraftChanged: ({ baseCss, draftCss, baseScalars, draftScalars, isDirty }) => {
                storedPayload = isDirty
                    ? buildThemeDraftStoragePayload({ baseCss, draftCss, baseScalars, draftScalars, hashFn, now: 100 })
                    : null;
            },
        });
        const puA = {};
        managerA.installPowerUserProxies(puA);
        managerA.setActiveTheme({
            name: 'OrthoTheme',
            source: 'user',
            custom_css: '/* v1 */',
            ...serverScalars,
        });

        puA.blur_strength = 14;
        puA.noShadows = false;
        expect(storedPayload).toEqual({
            scalarsBaseHash: hashFn(normalizedBaseJson),
            draftScalars: { blur_strength: 14, noShadows: false },
            updatedAt: 100,
        });
        expect(storedPayload.baseHash).toBeUndefined();
        expect(storedPayload.draftCss).toBeUndefined();

        // Remote device updates Custom CSS to /* v2 */ while scalars remain unchanged
        const remoteCssUpdatedDoc = {
            name: 'OrthoTheme',
            source: 'user',
            custom_css: '/* v2 */',
            ...serverScalars,
        };
        const mergedScalarDraft = reconcileThemeDraft({
            savedDraft: storedPayload,
            serverCss: remoteCssUpdatedDoc.custom_css,
            serverScalars: remoteCssUpdatedDoc,
            hashFn,
        });
        expect(mergedScalarDraft).toEqual({
            status: 'draft',
            css: '/* v2 */',
            scalars: { blur_strength: 14, noShadows: false },
            draftScalars: { blur_strength: 14, noShadows: false },
            scalarsBaseHash: hashFn(normalizedBaseJson),
        });
        expect(mergedScalarDraft.draftCss).toBeUndefined();

        managerA.setActiveTheme(remoteCssUpdatedDoc);
        managerA.setThemeDraft({ css: mergedScalarDraft.draftCss, scalars: mergedScalarDraft.draftScalars }, { notify: false });
        expect(puA.custom_css).toBe('/* v2 */');
        expect(puA.blur_strength).toBe(14);
        expect(puA.noShadows).toBe(false);

        // 2. Orthogonal merge B: local only edits Custom CSS, remote updates skin scalars -> auto-merges without conflict and keeps remote scalars
        let storedCssOnlyPayload = null;
        const managerB = createThemeManager({
            invalidateReads: jest.fn(),
            onThemeDraftChanged: ({ baseCss, draftCss, baseScalars, draftScalars, isDirty }) => {
                storedCssOnlyPayload = isDirty
                    ? buildThemeDraftStoragePayload({ baseCss, draftCss, baseScalars, draftScalars, hashFn, now: 200 })
                    : null;
            },
        });
        const puB = {};
        managerB.installPowerUserProxies(puB);
        managerB.setActiveTheme({
            name: 'OrthoThemeB',
            source: 'user',
            custom_css: '/* base css */',
            ...serverScalars,
        });

        puB.custom_css = '/* local css draft */';
        expect(storedCssOnlyPayload).toEqual({
            baseHash: hashFn('/* base css */'),
            draftCss: '/* local css draft */',
            updatedAt: 200,
        });
        expect(storedCssOnlyPayload.scalarsBaseHash).toBeUndefined();
        expect(storedCssOnlyPayload.draftScalars).toBeUndefined();

        const remoteScalarUpdatedDoc = {
            name: 'OrthoThemeB',
            source: 'user',
            custom_css: '/* base css */',
            ...serverScalars,
            blur_strength: 18,
        };
        const mergedCssDraft = reconcileThemeDraft({
            savedDraft: storedCssOnlyPayload,
            serverCss: remoteScalarUpdatedDoc.custom_css,
            serverScalars: remoteScalarUpdatedDoc,
            hashFn,
        });
        expect(mergedCssDraft).toEqual({
            status: 'draft',
            css: '/* local css draft */',
            scalars: {},
            draftCss: '/* local css draft */',
            baseHash: hashFn('/* base css */'),
        });
        expect(mergedCssDraft.draftScalars).toBeUndefined();

        managerB.setActiveTheme(remoteScalarUpdatedDoc);
        managerB.setThemeDraft({ css: mergedCssDraft.draftCss, scalars: mergedCssDraft.draftScalars }, { notify: false });
        expect(puB.custom_css).toBe('/* local css draft */');
        expect(puB.blur_strength).toBe(18);

        // 3. Conflict isolation: local edits scalar (blur_strength=14), remote updates BOTH blur_strength=22 AND Custom CSS to /* remote v2 */
        //    -> flags scalar conflict with draftCss=undefined so "Load local draft" never reverts remote /* remote v2 */ CSS
        const remoteBothUpdatedDoc = {
            name: 'OrthoTheme',
            source: 'user',
            custom_css: '/* remote v2 */',
            ...serverScalars,
            blur_strength: 22,
        };
        const scalarConflict = reconcileThemeDraft({
            savedDraft: storedPayload,
            serverCss: remoteBothUpdatedDoc.custom_css,
            serverScalars: remoteBothUpdatedDoc,
            hashFn,
        });
        expect(scalarConflict).toEqual({
            status: 'conflict',
            css: '/* remote v2 */',
            scalars: {},
            draftScalars: { blur_strength: 14, noShadows: false },
            scalarsBaseHash: hashFn(JSON.stringify(extractThemeBaseScalars(remoteBothUpdatedDoc))),
        });
        expect(scalarConflict.draftCss).toBeUndefined();

        // Simulate user clicking "Load local draft" after conflict
        managerA.setActiveTheme(remoteBothUpdatedDoc);
        managerA.setThemeDraft({ css: scalarConflict.draftCss, scalars: scalarConflict.draftScalars }, { notify: false });
        const reanchoredPayload = buildThemeDraftStoragePayload({
            baseCss: remoteBothUpdatedDoc.custom_css,
            draftCss: scalarConflict.draftCss,
            baseScalars: remoteBothUpdatedDoc,
            draftScalars: scalarConflict.draftScalars,
            hashFn,
            now: 300,
        });
        expect(puA.custom_css).toBe('/* remote v2 */');
        expect(puA.blur_strength).toBe(14);
        expect(puA.noShadows).toBe(false);
        expect(reanchoredPayload.draftCss).toBeUndefined();
        expect(reanchoredPayload.baseHash).toBeUndefined();
        expect(reanchoredPayload.draftScalars).toEqual({ blur_strength: 14, noShadows: false });
    });

    test('theme-manager abolishes automatic disk overwrite, keeps built-in extension overlays session-only, and disambiguates same-name coexistence', async () => {
        const readTheme = jest.fn(async (name, options) => {
            if (name === 'Lens' && options?.source === 'builtin') {
                return {
                    name: 'Lens',
                    source: 'builtin',
                    builtin: true,
                    builtin_stylesheet: 'css/themes/lens.css',
                    custom_css: '',
                    theme_meta: { upstream: 'lens' },
                };
            }
            if (name === 'Lens' && options?.source === 'user') {
                return {
                    name: 'Lens',
                    source: 'user',
                    builtin: false,
                    custom_css: '/* user lens disk master */',
                };
            }
            return null;
        });

        const onCustomCssApplied = jest.fn();
        const onThemeDraftChanged = jest.fn();
        const fetchStylesheet = jest.fn(async () => '/* built-in lens.css */');

        const manager = createThemeManager({
            readTheme,
            fetchStylesheet,
            invalidateReads: jest.fn(),
            onCustomCssApplied,
            onThemeDraftChanged,
        });

        // 1. Only built-in Lens exists -> themeKey stays 'Lens' (backward-compatible with saved palette preferences)
        manager.hydrateFromSettingsData({
            theme_directory: { names: ['Lens'], builtin: ['Lens'], user: [] },
        });
        expect(manager.hasNameCollision('Lens')).toBe(false);
        expect(manager.getThemeKey('Lens', 'builtin')).toBe('Lens');
        expect(manager.isBuiltin('Lens')).toBe(true);

        // 2. Same-name user Lens + built-in Lens coexist -> user-first bare name, builtin disambiguated as 'builtin:Lens'
        manager.hydrateFromSettingsData({
            theme_directory: { names: ['Lens', 'SoloUser'], builtin: ['Lens'], user: ['Lens', 'SoloUser'] },
        });
        expect(manager.hasUserTheme('Lens')).toBe(true);
        expect(manager.hasBuiltinTheme('Lens')).toBe(true);
        expect(manager.hasNameCollision('Lens')).toBe(true);
        expect(manager.isBuiltin('Lens')).toBe(false);
        expect(manager.isBuiltin('Lens', 'builtin')).toBe(true);
        expect(manager.getThemeKey('Lens', 'user')).toBe('Lens');
        expect(manager.getThemeKey('Lens', 'builtin')).toBe('builtin:Lens');
        expect(manager.listThemeEntries().filter((e) => e.name === 'Lens').map((e) => e.source)).toEqual(['user', 'builtin']);

        const powerUser = {};
        manager.installPowerUserProxies(powerUser);

        // 3. Load user Lens -> edit custom_css stays in session draft without mutating disk master
        const userLens = await manager.ensureThemeLoaded('Lens', { source: 'user' });
        expect(readTheme).toHaveBeenCalledWith('Lens', { source: 'user' });
        manager.setActiveTheme(userLens);
        expect(manager.getActiveThemeKey()).toBe('Lens');
        expect(manager.hasUnsavedCustomCssDraft()).toBe(false);

        powerUser.custom_css = '/* unsaved user edit */';
        expect(powerUser.custom_css).toBe('/* unsaved user edit */');
        expect(manager.getActiveThemeBaseCss()).toBe('/* user lens disk master */');
        expect(manager.hasUnsavedThemeDraft()).toBe(true);
        expect(onThemeDraftChanged).toHaveBeenLastCalledWith(expect.objectContaining({
            name: 'Lens',
            source: 'user',
            themeKey: 'Lens',
            baseCss: '/* user lens disk master */',
            draftCss: '/* unsaved user edit */',
            draftScalars: {},
            cssDirty: true,
            scalarsDirty: false,
            isDirty: true,
        }));
        expect(manager.getCachedTheme('Lens', 'user').custom_css).toBe('/* user lens disk master */');

        // Discard restores base CSS and scalars; explicit registerSavedTheme commits and clears draft
        expect(manager.discardThemeDraft().css).toBe('/* user lens disk master */');
        expect(manager.hasUnsavedThemeDraft()).toBe(false);
        powerUser.custom_css = '/* saved update */';
        manager.registerSavedTheme({ name: 'Lens', custom_css: '/* saved update */' });
        expect(manager.hasUnsavedThemeDraft()).toBe(false);
        expect(manager.getActiveThemeBaseCss()).toBe('/* saved update */');

        // 4. Switch to built-in Lens -> external extension writing power_user.custom_css applies to #custom-style session-only
        const builtinLens = await manager.ensureThemeLoaded('Lens', { source: 'builtin' });
        expect(readTheme).toHaveBeenCalledWith('Lens', { source: 'builtin' });
        manager.setActiveTheme(builtinLens);
        expect(manager.getActiveThemeKey()).toBe('builtin:Lens');

        const mountPromise = manager.mountBuiltinStylesheet(builtinLens.builtin_stylesheet);
        const builtinLink = document.getElementById(BUILTIN_THEME_STYLE_ID);
        expect(builtinLink).not.toBeNull();
        builtinLink.dispatchEvent(new Event('load'));
        await mountPromise;

        powerUser.custom_css = '/* extension session overlay */';
        expect(powerUser.custom_css).toBe('/* extension session overlay */');
        expect(document.getElementById(CUSTOM_STYLE_ID)?.textContent).toBe('/* extension session overlay */');
        expect(manager.getActiveThemeBaseCss()).toBe('');
        expect(onCustomCssApplied).toHaveBeenLastCalledWith('/* extension session overlay */', { builtinSessionOverlay: true });

        // Verify <head> stylesheet ordering: #builtin-theme-style precedes #custom-style
        const headIds = Array.from(document.head.children).map((el) => el.id);
        expect(headIds.indexOf(BUILTIN_THEME_STYLE_ID)).toBeGreaterThanOrEqual(0);
        expect(headIds.indexOf(CUSTOM_STYLE_ID)).toBeGreaterThanOrEqual(0);
        expect(headIds.indexOf(BUILTIN_THEME_STYLE_ID)).toBeLessThan(headIds.indexOf(CUSTOM_STYLE_ID));

        // Snapshot derived from built-in Lens uses builtin_stylesheet (not extension session overlay) and preserves metadata
        const snapshot = await manager.buildIndependentThemeSnapshot({
            name: 'Lens (Copy)',
            baseFields: { font_scale: 1.05 },
            sourceTheme: builtinLens,
        });
        expect(snapshot.custom_css).toBe('/* built-in lens.css */');
        expect(snapshot.theme_meta).toEqual({ upstream: 'lens' });
        expect(snapshot.builtin).toBeUndefined();
        expect(snapshot.source).toBeUndefined();

        // Explicit cleared palettes in baseFields are not resurrected from user sourceTheme
        const userWithPalettes = {
            name: 'PaletteUser',
            source: 'user',
            builtin: false,
            custom_css: 'body{}',
            palettes: {
                default: 'a',
                items: [
                    { id: 'a', label: 'A', title: 'A' },
                    { id: 'b', label: 'B', title: 'B' },
                ],
            },
        };
        const clearedSnapshot = await manager.buildIndependentThemeSnapshot({
            name: 'PaletteUser (Copy)',
            baseFields: { palettes: undefined },
            sourceTheme: userWithPalettes,
        });
        expect(clearedSnapshot.palettes).toBeUndefined();

        // Deleting user Lens reveals built-in Lens without collision, collapsing themeKey back to 'Lens'
        manager.removeDeletedTheme('Lens', 'user');
        expect(manager.hasNameCollision('Lens')).toBe(false);
        expect(manager.hasBuiltinTheme('Lens')).toBe(true);
        expect(manager.getThemeKey('Lens', 'builtin')).toBe('Lens');
    });

    test('maintains #builtin-theme-style -> #custom-style -> #theme-overrides-style tail anchor order and cleans up on link load error', async () => {
        const overridesLink = document.createElement('link');
        overridesLink.id = THEME_OVERRIDES_STYLE_ID;
        overridesLink.rel = 'stylesheet';
        overridesLink.href = 'css/theme-overrides.css';
        document.head.appendChild(overridesLink);

        const onStylesheetLoaded = jest.fn();
        const manager = createThemeManager({
            invalidateReads: jest.fn(),
            onStylesheetLoaded,
        });

        const mount1 = manager.mountBuiltinStylesheet('css/themes/lens.css');
        const builtinEl = document.getElementById(BUILTIN_THEME_STYLE_ID);
        expect(builtinEl).not.toBeNull();
        expect(builtinEl.getAttribute('href')).toBe('css/themes/lens.css');
        builtinEl.dispatchEvent(new Event('load'));
        await mount1;
        expect(onStylesheetLoaded).toHaveBeenCalledTimes(1);

        manager.applyCustomStyleTag('body { color: white; }');
        const customEl = document.getElementById(CUSTOM_STYLE_ID);
        const idxOf = (el) => Array.from(document.head.children).indexOf(el);
        expect(idxOf(builtinEl)).toBeLessThan(idxOf(customEl));
        expect(idxOf(customEl)).toBeLessThan(idxOf(overridesLink));

        // Even if #custom-style is appended after #theme-overrides-style, mounting restores tail order
        document.head.appendChild(customEl);
        expect(idxOf(customEl)).toBeGreaterThan(idxOf(overridesLink));
        await manager.mountBuiltinStylesheet('css/themes/lens.css');
        expect(idxOf(builtinEl)).toBeLessThan(idxOf(customEl));
        expect(idxOf(customEl)).toBeLessThan(idxOf(overridesLink));

        // Clearing built-in stylesheet removes #builtin-theme-style cleanly
        await manager.mountBuiltinStylesheet('');
        expect(document.getElementById(BUILTIN_THEME_STYLE_ID)).toBeNull();

        // Failing stylesheet link rejects, removes the broken <link>, and does not invoke onStylesheetLoaded
        onStylesheetLoaded.mockClear();
        const failedMount = manager.mountBuiltinStylesheet('css/themes/broken.css');
        const brokenLink = document.getElementById(BUILTIN_THEME_STYLE_ID);
        expect(brokenLink).not.toBeNull();
        brokenLink.dispatchEvent(new Event('error'));
        await expect(failedMount).rejects.toThrow('Failed to load built-in theme stylesheet');
        expect(document.getElementById(BUILTIN_THEME_STYLE_ID)).toBeNull();
        expect(onStylesheetLoaded).not.toHaveBeenCalled();
    });

    test('named-resource-read and settings-resource-read propagate user directory and theme_source across bootstrap and full loads', async () => {
        const fetchedUrls = [];
        const userDocs = {
            Lens: { name: 'Lens', custom_css: '/* user lens */' },
            MyTheme: { name: 'MyTheme', custom_css: '/* custom */' },
        };
        const builtinDocs = {
            Lens: { name: 'Lens', builtin: true, builtin_stylesheet: 'css/themes/lens.css', custom_css: '' },
            Azure: { name: 'Azure', builtin: true, custom_css: '' },
        };
        let activeSettings = {
            main_api: 'openai',
            power_user: {
                theme: 'Lens',
                theme_source: 'builtin',
            },
        };

        globalThis.fetch = jest.fn(async (url) => {
            const urlText = String(url);
            fetchedUrls.push(urlText);
            if (urlText.startsWith('/api/bootstrap/metadata')) {
                return createJsonResponse({ account: 'default-user', enable_extensions: false, enable_accounts: false });
            }
            const parsed = new URL(urlText, 'http://127.0.0.1');
            if (parsed.pathname === '/api/settings/fields') {
                const { containers, groups, fields } = buildGroupedSettingsStructure(activeSettings);
                return createJsonResponse({
                    containers,
                    groups: [...groups.keys()].map((id) => ({ id, etag: `W/"g:${id}"` })),
                    fields: [...fields.keys()].map((path) => ({ path, etag: `W/"f:${path}"` })),
                }, { etag: 'W/"dir"' });
            }
            if (parsed.pathname === '/api/settings/group') {
                const groupId = parsed.searchParams.get('group');
                const { groups } = buildGroupedSettingsStructure(activeSettings);
                return createJsonResponse({ group: groupId, fields: groups.get(groupId) }, { etag: `W/"g:${groupId}"` });
            }
            if (parsed.pathname === '/api/settings/field') {
                const fieldPath = parsed.searchParams.get('path');
                const { fields } = buildGroupedSettingsStructure(activeSettings);
                return createJsonResponse(fields.get(fieldPath), { etag: `W/"f:${fieldPath}"` });
            }
            if (parsed.pathname === '/api/resources/catalog') {
                const builtinList = Object.keys(builtinDocs).sort((a, b) => a.localeCompare(b));
                const userList = Object.keys(userDocs).sort((a, b) => a.localeCompare(b));
                const allNames = [...new Set([...builtinList, ...userList])].sort((a, b) => a.localeCompare(b));
                return createJsonResponse({
                    presets: {
                        novel: [],
                        openai: [],
                        textgenerationwebui: [],
                        kobold: [],
                        instruct: [],
                        context: [],
                        sysprompt: [],
                        reasoning: [],
                    },
                    worldInfo: { names: [], items: [] },
                    themes: {
                        names: allNames,
                        builtin: builtinList,
                        user: userList,
                    },
                    movingUI: [],
                    quickReplies: [],
                });
            }
            if (parsed.pathname === '/api/themes/list') {
                const builtinList = Object.keys(builtinDocs).sort((a, b) => a.localeCompare(b));
                const userList = Object.keys(userDocs).sort((a, b) => a.localeCompare(b));
                const allNames = [...new Set([...builtinList, ...userList])].sort((a, b) => a.localeCompare(b));
                return createJsonResponse({
                    names: allNames,
                    builtin: builtinList,
                    user: userList,
                });
            }
            if (parsed.pathname === '/api/themes/get') {
                const name = parsed.searchParams.get('name');
                const source = parsed.searchParams.get('source');
                if (source === 'builtin') {
                    return builtinDocs[name] ? createJsonResponse(builtinDocs[name]) : createJsonResponse({ error: 'not_found' }, { status: 404 });
                }
                if (source === 'user') {
                    return userDocs[name] ? createJsonResponse(userDocs[name]) : createJsonResponse({ error: 'not_found' }, { status: 404 });
                }
                const fallback = userDocs[name] ?? builtinDocs[name];
                return fallback ? createJsonResponse(fallback) : createJsonResponse({ error: 'not_found' }, { status: 404 });
            }
            if (parsed.pathname === '/api/presets/list' || parsed.pathname === '/api/worldinfo/list' || parsed.pathname === '/api/moving-ui/list' || parsed.pathname === '/api/quick-replies/list') {
                return createJsonResponse({ names: [] });
            }
            return createJsonResponse({}, { status: 404 });
        });

        // 1. Direct named-resource-read APIs
        const dir = await listThemeDirectory();
        expect(dir).toEqual({
            names: ['Azure', 'Lens', 'MyTheme'],
            builtin: ['Azure', 'Lens'],
            user: ['Lens', 'MyTheme'],
        });

        const builtinLens = await readThemeDocument('Lens', { source: 'builtin' });
        const userLens = await readThemeDocument('Lens', { source: 'user' });
        expect(builtinLens).toMatchObject({ name: 'Lens', source: 'builtin', builtin: true, builtin_stylesheet: 'css/themes/lens.css' });
        expect(userLens).toMatchObject({ name: 'Lens', source: 'user', builtin: false, custom_css: '/* user lens */' });
        expect(fetchedUrls.some((u) => u.includes('/api/themes/get?') && u.includes('name=Lens') && u.includes('source=builtin'))).toBe(true);
        expect(fetchedUrls.some((u) => u.includes('/api/themes/get?') && u.includes('name=Lens') && u.includes('source=user'))).toBe(true);

        const allDocs = await loadAllThemeDocuments(dir);
        const lensPair = allDocs.filter((d) => d.name === 'Lens');
        expect(lensPair.map((d) => d.source)).toEqual(['user', 'builtin']);
        expect(allDocs).toHaveLength(4);

        // 2. loadSettingsEnvelope({ bootstrap: true }) respects power_user.theme_source === 'builtin'
        resetResourceReads();
        const bootEnv = await loadSettingsEnvelope({ bootstrap: true });
        expect(bootEnv.theme_directory).toEqual(dir);
        expect(bootEnv.active_theme).toMatchObject({ name: 'Lens', source: 'builtin', builtin: true });
        const bootLensEntries = bootEnv.themes.filter((t) => t.name === 'Lens');
        expect(bootLensEntries).toHaveLength(2);
        expect(bootLensEntries[0]).toMatchObject({ name: 'Lens', source: 'user', builtin: false, _summary: true });
        expect(bootLensEntries[1]).toMatchObject({ name: 'Lens', source: 'builtin', builtin: true, builtin_stylesheet: 'css/themes/lens.css' });
        expect(bootLensEntries[1]._summary).toBeUndefined();

        // 3. loadSettingsEnvelope({ bootstrap: false }) without theme_source resolves user-first
        activeSettings = { main_api: 'openai', power_user: { theme: 'Lens' } };
        resetResourceReads();
        const fullEnv = await loadSettingsEnvelope({ bootstrap: false });
        expect(fullEnv.themes).toHaveLength(4);
        expect(fullEnv.active_theme).toMatchObject({ name: 'Lens', source: 'user', builtin: false, custom_css: '/* user lens */' });

        // 4. loadSettingsEnvelope({ bootstrap: true }) falls back to built-in Lens when stale theme_source === 'user' no longer exists
        delete userDocs.Lens;
        activeSettings = { main_api: 'openai', power_user: { theme: 'Lens', theme_source: 'user' } };
        resetResourceReads();
        const fallbackEnv = await loadSettingsEnvelope({ bootstrap: true });
        expect(fallbackEnv.active_theme).toMatchObject({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
        });
        const fallbackLens = fallbackEnv.themes.filter((t) => t.name === 'Lens');
        expect(fallbackLens).toHaveLength(1);
        expect(fallbackLens[0]._summary).toBeUndefined();
        expect(fallbackLens[0].source).toBe('builtin');
    });
});
