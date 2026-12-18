/** @jest-environment jsdom */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { createThemeManager } from '../../public/scripts/theme-manager.js';
import {
    THEME_PALETTES_STORAGE_KEY,
    THEME_PALETTE_CURRENT_NAME_ID,
    THEME_PALETTE_ROW_ID,
    THEME_PALETTE_STRIP_ID,
    __resetThemePalettesForTests,
    getStoredThemePalettePreference,
    initThemePalettes,
    rebindActiveThemePaletteKey,
    setStoredThemePalettePreference,
    syncThemePalettes,
    cleanupDeletedThemePalettePreference,
} from '../../public/scripts/theme-palettes.js';
import {
    THEME_APPEARANCE_BADGE_ID,
    THEME_APPEARANCE_DRAWER_ID,
    THEME_APPEARANCE_PANEL_ID,
    __resetThemeAppearanceForTests,
    initThemeAppearance,
    rebindActiveThemeAppearanceKey,
    resetThemeAppearance,
    syncThemeAppearance,
} from '../../public/scripts/theme-appearance.js';
import { createThemeLifecycle } from '../../public/scripts/theme-lifecycle.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LENS_THEME = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'default/content/themes/Lens.json'), 'utf8'));

function mountThemeDom() {
    document.body.innerHTML = `
        <div id="UI-presets-block">
            <select id="themes"></select>
            <div id="${THEME_PALETTE_ROW_ID}" class="theme-palette-row" hidden>
                <div class="theme-palette-row-header">
                    <span class="theme-palette-row-label">Theme palette</span>
                    <span id="${THEME_PALETTE_CURRENT_NAME_ID}" class="theme-palette-row-current"></span>
                </div>
                <div id="${THEME_PALETTE_STRIP_ID}" role="radiogroup"></div>
            </div>
            <div id="${THEME_APPEARANCE_DRAWER_ID}" class="inline-drawer" hidden>
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b><span>Reading &amp; Appearance</span></b>
                    <span id="${THEME_APPEARANCE_BADGE_ID}" hidden></span>
                </div>
                <div class="inline-drawer-content">
                    <div id="${THEME_APPEARANCE_PANEL_ID}"></div>
                </div>
            </div>
        </div>
    `;
}

function encodePointer(segment) {
    return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

function createHarness({
    builtinDocs = [],
    userDocs = [],
    initialActive = null,
    initialOverrides = {},
    initialDrafts = {},
    initialPalettePrefs = {},
    deleteStatusByName = {},
    applyThemeFailNames = new Set(),
} = {}) {
    const serverUserStore = new Map(userDocs.map((doc) => [doc.name, JSON.parse(JSON.stringify(doc))]));
    const serverBuiltinStore = new Map(builtinDocs.map((doc) => [doc.name, JSON.parse(JSON.stringify(doc))]));
    const serverTrashStore = new Map();
    let trashCounter = 0;
    const cssDrafts = new Map(Object.entries(initialDrafts));
    const powerUser = {
        theme: initialActive?.name || '',
        theme_overrides: JSON.parse(JSON.stringify(initialOverrides)),
    };
    if (initialActive && serverBuiltinStore.has(initialActive.name) && serverUserStore.has(initialActive.name)) {
        powerUser.theme_source = initialActive.source;
    }
    const serverSettings = {
        power_user: JSON.parse(JSON.stringify(powerUser)),
    };

    if (Object.keys(initialPalettePrefs).length > 0) {
        localStorage.setItem(THEME_PALETTES_STORAGE_KEY, JSON.stringify(initialPalettePrefs));
    }

    const themeManager = createThemeManager({
        readTheme: async (name, opts = {}) => {
            if (opts?.source === 'builtin') {
                return serverBuiltinStore.get(name) ? JSON.parse(JSON.stringify(serverBuiltinStore.get(name))) : null;
            }
            if (opts?.source === 'user') {
                return serverUserStore.get(name) ? JSON.parse(JSON.stringify(serverUserStore.get(name))) : null;
            }
            if (serverUserStore.has(name)) {
                return JSON.parse(JSON.stringify(serverUserStore.get(name)));
            }
            if (serverBuiltinStore.has(name)) {
                return JSON.parse(JSON.stringify(serverBuiltinStore.get(name)));
            }
            return null;
        },
        invalidateReads: jest.fn(),
    });

    themeManager.hydrateFromSettingsData({
        theme_directory: {
            builtin: [...serverBuiltinStore.keys()],
            user: [...serverUserStore.keys()],
            names: [...new Set([...serverBuiltinStore.keys(), ...serverUserStore.keys()])],
        },
        themes: [
            ...[...serverBuiltinStore.values()].map((doc) => ({ ...doc, source: 'builtin', builtin: true })),
            ...[...serverUserStore.values()].map((doc) => ({ ...doc, source: 'user', builtin: false })),
        ],
    });

    const getOverride = (key) => {
        const entry = powerUser.theme_overrides?.[key];
        return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
    };
    const patchOverride = (key, patch) => {
        if (!key) return;
        if (!powerUser.theme_overrides || typeof powerUser.theme_overrides !== 'object') {
            powerUser.theme_overrides = {};
        }
        const next = { ...(powerUser.theme_overrides[key] || {}) };
        for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === undefined) delete next[k];
            else next[k] = v;
        }
        if (Object.keys(next).length > 0) powerUser.theme_overrides[key] = next;
        else delete powerUser.theme_overrides[key];
    };

    initThemePalettes({
        readSavedMode: (themeKey) => getOverride(themeKey)?.palette ?? null,
        writeSavedMode: (themeKey, mode) => patchOverride(themeKey, { palette: mode ?? null }),
    });
    initThemeAppearance({
        getOverride,
        patchOverride,
    });

    const applyTheme = jest.fn(async (name, { source } = {}) => {
        if (applyThemeFailNames.has(name)) {
            throw new Error(`Apply failed for ${name}`);
        }
        const doc = await themeManager.ensureThemeLoaded(name, { source });
        if (!doc) return false;
        themeManager.setActiveTheme(doc);
        const key = themeManager.getThemeKey(doc.name, doc.source);
        syncThemePalettes(key, doc.palettes, { legacyThemeName: doc.name, notify: false });
        syncThemeAppearance(key);
        return true;
    });

    const resetToNoTheme = jest.fn(async () => {
        syncThemePalettes('', null, { notify: false });
        syncThemeAppearance('');
    });

    const renderSelect = jest.fn();
    const saveSettings = jest.fn(() => {
        serverSettings.power_user = JSON.parse(JSON.stringify(powerUser));
    });
    const flushPendingSettingsSave = jest.fn(async () => {
        serverSettings.power_user = JSON.parse(JSON.stringify(powerUser));
    });
    const reconcileServerSettingsDelta = jest.fn((operations = []) => {
        for (const op of operations) {
            if (!op?.path?.startsWith('/power_user/theme_overrides/')) {
                continue;
            }
            const rawKey = op.path.slice('/power_user/theme_overrides/'.length);
            const key = rawKey.replace(/~1/g, '/').replace(/~0/g, '~');
            if (op.op === 'remove') {
                delete powerUser.theme_overrides?.[key];
            } else if (op.op === 'add' || op.op === 'replace') {
                powerUser.theme_overrides = powerUser.theme_overrides || {};
                powerUser.theme_overrides[key] = JSON.parse(JSON.stringify(op.value));
            }
        }
    });

    let pendingDraftKey = null;
    const clearPendingCssDraft = jest.fn((key) => {
        if (pendingDraftKey === key) pendingDraftKey = null;
    });

    const fetchFn = jest.fn(async (url, init = {}) => {
        const body = init.body ? JSON.parse(init.body) : {};
        const okJson = (data, status = 200) => ({
            ok: true,
            status,
            text: async () => JSON.stringify(data),
            json: async () => data,
        });
        const errJson = (data, status) => ({
            ok: false,
            status,
            text: async () => JSON.stringify(data),
            json: async () => data,
        });

        if (url === '/api/themes/delete-batch') {
            const names = Array.isArray(body.names) ? body.names : [];
            const undoable = body.undoable !== false;
            const deleted = [];
            const failed = [];
            const records = [];
            const overrideRollback = [];
            const operations = [];

            for (const name of names) {
                const overrideStatus = deleteStatusByName[name];
                if (overrideStatus) {
                    if (names.length === 1) {
                        return errJson({ error: `Forced error ${overrideStatus}`, code: 'delete_failed' }, overrideStatus);
                    }
                    failed.push({ name, code: 'delete_failed', error: `Forced error ${overrideStatus}` });
                    continue;
                }
                if (!serverUserStore.has(name)) {
                    if (serverBuiltinStore.has(name)) {
                        return errJson({ error: 'Built-in themes are read-only.', code: 'builtin_theme_readonly' }, 403);
                    }
                    if (names.length === 1) {
                        return errJson({ error: 'Theme not found.', code: 'not_found' }, 404);
                    }
                    failed.push({ name, code: 'not_found', error: 'Theme not found.' });
                    continue;
                }
                records.push({ name, doc: serverUserStore.get(name) });
            }

            if (records.length === 0) {
                return okJson({
                    ok: true,
                    undoToken: null,
                    expiresAt: null,
                    deleted: [],
                    failed,
                    settingsDelta: { operations: [] },
                });
            }

            for (const rec of records) {
                serverUserStore.delete(rec.name);
                deleted.push(rec.name);
                if (Object.prototype.hasOwnProperty.call(serverSettings.power_user.theme_overrides || {}, rec.name)) {
                    const prevVal = serverSettings.power_user.theme_overrides[rec.name];
                    delete serverSettings.power_user.theme_overrides[rec.name];
                    operations.push({
                        op: 'remove',
                        path: `/power_user/theme_overrides/${encodePointer(rec.name)}`,
                    });
                    overrideRollback.push({ name: rec.name, value: prevVal });
                }
            }

            let undoToken = null;
            if (undoable) {
                trashCounter += 1;
                undoToken = `trash-theme-${trashCounter}`;
                serverTrashStore.set(undoToken, { records, overrideRollback });
            }

            return okJson({
                ok: true,
                undoToken,
                expiresAt: undoToken ? Date.now() + 600000 : null,
                deleted,
                failed,
                settingsDelta: { operations },
            });
        }

        if (url === '/api/trash/restore') {
            const entry = serverTrashStore.get(body.tokenId);
            if (!entry) {
                return errJson({ error: 'Trash entry not found.', code: 'trash_not_found' }, 404);
            }
            const conflicts = entry.records
                .filter((rec) => serverUserStore.has(rec.name))
                .map((rec) => ({ kind: 'theme', name: rec.name, target: rec.name, reason: 'target_exists' }));
            if (conflicts.length > 0) {
                return errJson({ error: 'Restore target already exists.', code: 'restore_collision', conflicts }, 409);
            }

            const operations = [];
            for (const rec of entry.records) {
                serverUserStore.set(rec.name, JSON.parse(JSON.stringify(rec.doc)));
            }
            for (const ov of entry.overrideRollback) {
                serverSettings.power_user.theme_overrides = serverSettings.power_user.theme_overrides || {};
                if (!Object.prototype.hasOwnProperty.call(serverSettings.power_user.theme_overrides, ov.name)) {
                    serverSettings.power_user.theme_overrides[ov.name] = JSON.parse(JSON.stringify(ov.value));
                    operations.push({
                        op: 'add',
                        path: `/power_user/theme_overrides/${encodePointer(ov.name)}`,
                        value: JSON.parse(JSON.stringify(ov.value)),
                    });
                }
            }
            serverTrashStore.delete(body.tokenId);
            return okJson({
                ok: true,
                kind: 'theme',
                restored: {
                    repoRecords: entry.records.map((rec) => ({ kind: 'theme', bucket: 'themes', name: rec.name })),
                },
                settingsDelta: { operations },
            });
        }

        if (url === '/api/trash/commit') {
            const existed = serverTrashStore.delete(body.tokenId);
            return okJson({ ok: true, alreadyPurged: !existed });
        }

        throw new Error(`Unexpected fetch URL: ${url}`);
    });

    if (initialActive) {
        const srcDoc = initialActive.source === 'builtin'
            ? serverBuiltinStore.get(initialActive.name)
            : serverUserStore.get(initialActive.name);
        themeManager.setActiveTheme({ ...srcDoc, source: initialActive.source, builtin: initialActive.source === 'builtin' });
        const key = themeManager.getThemeKey(initialActive.name, initialActive.source);
        syncThemePalettes(key, srcDoc.palettes, { legacyThemeName: initialActive.name, notify: false });
        syncThemeAppearance(key);
    }

    const lifecycle = createThemeLifecycle({
        themeManager,
        powerUser,
        fetchFn,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        flushPendingSettingsSave,
        reconcileServerSettingsDelta,
        invalidateThemeReads: jest.fn(),
        readCssDraft: (key) => cssDrafts.get(key) ?? null,
        writeCssDraft: (key, draft) => cssDrafts.set(key, draft),
        clearCssDraft: (key) => cssDrafts.delete(key),
        clearPendingCssDraft,
        readPalettePref: (key) => getStoredThemePalettePreference(key),
        setPalettePref: (key, mode) => setStoredThemePalettePreference(key, mode),
        cleanupPalettePref: (deletedKey, opts) => cleanupDeletedThemePalettePreference(deletedKey, opts),
        rebindActiveThemeKeys: (nextKey) => {
            rebindActiveThemePaletteKey(nextKey);
            rebindActiveThemeAppearanceKey(nextKey);
        },
        applyTheme,
        resetToNoTheme,
        renderSelect,
        saveSettings,
    });

    return {
        lifecycle,
        themeManager,
        powerUser,
        serverUserStore,
        serverTrashStore,
        cssDrafts,
        fetchFn,
        flushPendingSettingsSave,
        reconcileServerSettingsDelta,
        applyTheme,
        resetToNoTheme,
        renderSelect,
        saveSettings,
        clearPendingCssDraft,
        setPendingDraftKey: (k) => { pendingDraftKey = k; },
        getPendingDraftKey: () => pendingDraftKey,
    };
}

describe('Theme lifecycle: list, atomic delete-batch, collision migration, and trash undo', () => {
    beforeEach(() => {
        __resetThemePalettesForTests();
        __resetThemeAppearanceForTests();
        localStorage.clear();
        document.documentElement.className = '';
        document.documentElement.style.cssText = '';
        delete document.documentElement.dataset.themePalette;
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
        });
        mountThemeDom();
    });

    afterEach(() => {
        __resetThemePalettesForTests();
        __resetThemeAppearanceForTests();
        localStorage.clear();
    });

    test('listThemes and getActiveTheme report normalized entries including colliding builtin/user keys', () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'Lens', custom_css: '/* user lens */' },
                { name: 'Harbor', custom_css: '/* harbor */' },
            ],
            initialActive: { name: 'Lens', source: 'builtin' },
        });

        expect(h.lifecycle.listThemes()).toEqual([
            { name: 'Harbor', source: 'user', builtin: false, key: 'Harbor', active: false },
            { name: 'Lens', source: 'user', builtin: false, key: 'Lens', active: false },
            { name: 'Lens', source: 'builtin', builtin: true, key: 'builtin:Lens', active: true },
        ]);
        expect(h.lifecycle.getActiveTheme()).toEqual({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            key: 'builtin:Lens',
            active: true,
        });
    });

    test('deleteUserTheme deletes non-undoably via /api/themes/delete-batch with idempotency header and without switching active theme', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'ActiveUser', custom_css: '/* active */' },
                { name: 'UnusedOne', custom_css: '/* unused */' },
            ],
            initialActive: { name: 'ActiveUser', source: 'user' },
            initialOverrides: {
                ActiveUser: { ui_font: { preset: 'sys-sans' } },
                UnusedOne: { ui_font: { preset: 'sys-serif' }, palette: 'dusk' },
            },
            initialDrafts: {
                UnusedOne: { baseHash: 'h1', draftCss: 'body { color: red; }', updatedAt: 1 },
            },
            initialPalettePrefs: {
                UnusedOne: 'dusk',
                ActiveUser: 'night',
            },
        });
        h.setPendingDraftKey('UnusedOne');

        const result = await h.lifecycle.deleteUserTheme('UnusedOne');

        expect(result).toEqual({
            deleted: true,
            name: 'UnusedOne',
            wasActive: false,
            activeTheme: { name: 'ActiveUser', source: 'user', builtin: false, key: 'ActiveUser', active: true },
            fallbackError: null,
        });
        expect(h.flushPendingSettingsSave).toHaveBeenCalled();
        expect(h.reconcileServerSettingsDelta).toHaveBeenCalled();
        const [url, init] = h.fetchFn.mock.calls[0];
        expect(url).toBe('/api/themes/delete-batch');
        expect(init.headers['X-Idempotency-Key']).toBeTruthy();
        expect(JSON.parse(init.body)).toEqual({ names: ['UnusedOne'], undoable: false });
        expect(h.serverTrashStore.size).toBe(0);

        expect(h.applyTheme).not.toHaveBeenCalled();
        expect(h.resetToNoTheme).not.toHaveBeenCalled();
        expect(h.powerUser.theme).toBe('ActiveUser');
        expect(h.serverUserStore.has('UnusedOne')).toBe(false);
        expect(h.themeManager.hasUserTheme('UnusedOne')).toBe(false);
        expect(h.cssDrafts.has('UnusedOne')).toBe(false);
        expect(h.getPendingDraftKey()).toBeNull();
        expect(h.powerUser.theme_overrides).toEqual({
            ActiveUser: { ui_font: { preset: 'sys-sans' } },
        });
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({
            ActiveUser: 'night',
        });
        expect(h.renderSelect).toHaveBeenCalledWith('ActiveUser', 'user');
    });

    test('deleting a user theme that collides with the active built-in theme migrates overrides and rebinds palette & appearance keys without reapplying', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [{ name: 'Lens', custom_css: '/* user lens */' }],
            initialActive: { name: 'Lens', source: 'builtin' },
            initialOverrides: {
                'Lens': { ui_font: { preset: 'sys-mono' } },
                'builtin:Lens': { palette: 'mist', ui_font: { preset: 'sys-serif' } },
            },
            initialDrafts: {
                Lens: { baseHash: 'h1', draftCss: '/* draft */', updatedAt: 1 },
            },
            initialPalettePrefs: {
                'Lens': 'ink',
                'builtin:Lens': 'mist',
            },
        });

        const result = await h.lifecycle.deleteUserTheme('Lens');

        expect(result.wasActive).toBe(false);
        expect(result.activeTheme).toEqual({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            key: 'Lens',
            active: true,
        });
        expect(h.applyTheme).not.toHaveBeenCalled();
        expect(h.powerUser.theme).toBe('Lens');
        expect(h.powerUser.theme_source).toBeUndefined();
        expect(h.powerUser.theme_overrides).toEqual({
            Lens: { palette: 'mist', ui_font: { preset: 'sys-serif' } },
        });
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({
            Lens: 'mist',
        });

        const inkBtn = document.querySelector('#theme-palette-strip button[data-mode="ink"]');
        expect(inkBtn).not.toBeNull();
        inkBtn.click();
        expect(h.powerUser.theme_overrides.Lens.palette).toBe('ink');
        expect(h.powerUser.theme_overrides['builtin:Lens']).toBeUndefined();
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({ Lens: 'ink' });

        resetThemeAppearance();
        expect(h.powerUser.theme_overrides.Lens).toEqual({ palette: 'ink' });
        expect(h.powerUser.theme_overrides['builtin:Lens']).toBeUndefined();
    });

    test('deleteUserTheme falls back to the colliding built-in theme or remaining entry when deleting the active user theme', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'Lens', custom_css: '/* user lens */' },
                { name: 'Harbor', custom_css: '/* harbor */' },
            ],
            initialActive: { name: 'Lens', source: 'user' },
            initialOverrides: {
                'Lens': { ui_font: { preset: 'sys-mono' } },
                'builtin:Lens': { palette: 'mist' },
            },
        });

        const result = await h.lifecycle.deleteUserTheme('Lens');

        expect(result.wasActive).toBe(true);
        expect(h.applyTheme).toHaveBeenCalledTimes(1);
        expect(h.applyTheme).toHaveBeenCalledWith('Lens', { source: 'builtin' });
        expect(h.powerUser.theme).toBe('Lens');
        expect(h.powerUser.theme_source).toBeUndefined();
        expect(h.powerUser.theme_overrides).toEqual({ Lens: { palette: 'mist' } });
    });

    test('deleteUserTheme rejects invalid names, built-in read-only themes, and HTTP errors without mutating state', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [{ name: 'Harbor', custom_css: '/* harbor */' }],
            initialActive: { name: 'Lens', source: 'builtin' },
            initialOverrides: { Harbor: { ui_font: { preset: 'sys-serif' } } },
            initialDrafts: { Harbor: { baseHash: 'h1', draftCss: '/* draft */', updatedAt: 1 } },
            initialPalettePrefs: { Harbor: 'dusk' },
            deleteStatusByName: { Harbor: 500 },
        });

        await expect(h.lifecycle.deleteUserTheme('')).rejects.toMatchObject({ code: 'invalid_args' });
        await expect(h.lifecycle.deleteUserTheme('Lens')).rejects.toMatchObject({ code: 'builtin_theme_readonly', status: 403 });
        expect(h.fetchFn).not.toHaveBeenCalled();

        await expect(h.lifecycle.deleteUserTheme('Harbor')).rejects.toMatchObject({ code: 'delete_failed', status: 500 });
        expect(h.themeManager.hasUserTheme('Harbor')).toBe(true);
        expect(h.cssDrafts.has('Harbor')).toBe(true);
        expect(h.powerUser.theme_overrides.Harbor).toEqual({ ui_font: { preset: 'sys-serif' } });
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY)).Harbor).toBe('dusk');
    });

    test('deleteUserThemes sends one batch request with at most one fallback switch and preserves partial failures', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'Alpha', custom_css: '/* a */' },
                { name: 'Beta', custom_css: '/* b */' },
                { name: 'Gamma', custom_css: '/* c */' },
            ],
            initialActive: { name: 'Alpha', source: 'user' },
            deleteStatusByName: { Beta: 500 },
        });

        const batch = await h.lifecycle.deleteUserThemes(['Alpha', 'Beta', 'Gamma']);

        expect(batch.removed).toEqual(['Alpha', 'Gamma']);
        expect(batch.failed.map((item) => item.name)).toEqual(['Beta']);
        expect(typeof batch.undoToken).toBe('string');
        expect(batch.wasActiveName).toBe('Alpha');
        expect(h.applyTheme).toHaveBeenCalledTimes(1);
        expect(h.applyTheme).toHaveBeenCalledWith('Beta', { source: 'user' });
        expect(h.themeManager.hasUserTheme('Alpha')).toBe(false);
        expect(h.themeManager.hasUserTheme('Gamma')).toBe(false);
        expect(h.themeManager.hasUserTheme('Beta')).toBe(true);
    });

    test('restoreDeletedThemes restores unused themes via /api/trash/restore without switching active theme and re-applies active theme when it was deleted', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'ActiveUser', custom_css: '/* active */' },
                { name: 'SpareA', custom_css: '/* a */' },
                { name: 'SpareB', custom_css: '/* b */' },
            ],
            initialActive: { name: 'ActiveUser', source: 'user' },
            initialOverrides: {
                SpareA: { ui_font: { preset: 'sys-serif' } },
            },
            initialDrafts: {
                SpareA: { baseHash: 'h1', draftCss: '/* unsaved a */', updatedAt: 1 },
            },
            initialPalettePrefs: {
                SpareA: 'mist',
            },
        });

        const batch = await h.lifecycle.deleteUserThemes(['SpareA', 'SpareB']);
        expect(h.applyTheme).not.toHaveBeenCalled();

        await h.lifecycle.restoreDeletedThemes(batch.undoToken, {
            deletedNames: batch.removed,
            wasActiveName: batch.wasActiveName,
            localExtrasByName: batch.localExtrasByName,
        });

        expect(h.applyTheme).not.toHaveBeenCalled();
        expect(h.powerUser.theme).toBe('ActiveUser');
        expect(h.themeManager.hasUserTheme('SpareA')).toBe(true);
        expect(h.themeManager.hasUserTheme('SpareB')).toBe(true);
        expect(h.powerUser.theme_overrides.SpareA).toEqual({ ui_font: { preset: 'sys-serif' } });
        expect(h.cssDrafts.get('SpareA')?.draftCss).toBe('/* unsaved a */');
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY)).SpareA).toBe('mist');

        // Delete active user theme and undo: active theme should be re-applied.
        const activeBatch = await h.lifecycle.deleteUserThemes(['ActiveUser']);
        expect(activeBatch.wasActiveName).toBe('ActiveUser');
        expect(h.powerUser.theme).not.toBe('ActiveUser');
        h.applyTheme.mockClear();

        await h.lifecycle.restoreDeletedThemes(activeBatch.undoToken, {
            deletedNames: activeBatch.removed,
            wasActiveName: activeBatch.wasActiveName,
            localExtrasByName: activeBatch.localExtrasByName,
        });
        expect(h.applyTheme).toHaveBeenCalledTimes(1);
        expect(h.applyTheme).toHaveBeenCalledWith('ActiveUser', { source: 'user' });
        expect(h.powerUser.theme).toBe('ActiveUser');
    });

    test('restoring a colliding user theme migrates active built-in theme overrides and keys back to builtin:<name> cleanly', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [{ name: 'Lens', custom_css: '/* user lens */' }],
            initialActive: { name: 'Lens', source: 'builtin' },
            initialOverrides: {
                'Lens': { ui_font: { preset: 'sys-mono' } },
                'builtin:Lens': { palette: 'mist', ui_font: { preset: 'sys-serif' } },
            },
            initialPalettePrefs: {
                'Lens': 'ink',
                'builtin:Lens': 'mist',
            },
        });

        const batch = await h.lifecycle.deleteUserThemes(['Lens']);
        expect(h.powerUser.theme_source).toBeUndefined();
        expect(h.powerUser.theme_overrides).toEqual({
            Lens: { palette: 'mist', ui_font: { preset: 'sys-serif' } },
        });

        await h.lifecycle.restoreDeletedThemes(batch.undoToken, {
            deletedNames: batch.removed,
            wasActiveName: batch.wasActiveName,
            localExtrasByName: batch.localExtrasByName,
        });

        expect(h.applyTheme).not.toHaveBeenCalled();
        expect(h.powerUser.theme).toBe('Lens');
        expect(h.powerUser.theme_source).toBe('builtin');
        expect(h.powerUser.theme_overrides).toEqual({
            'Lens': { ui_font: { preset: 'sys-mono' } },
            'builtin:Lens': { palette: 'mist', ui_font: { preset: 'sys-serif' } },
        });
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({
            'Lens': 'ink',
            'builtin:Lens': 'mist',
        });

        const inkBtn = document.querySelector('#theme-palette-strip button[data-mode="ink"]');
        inkBtn.click();
        expect(h.powerUser.theme_overrides['builtin:Lens'].palette).toBe('ink');
        expect(h.powerUser.theme_overrides.Lens).toEqual({ ui_font: { preset: 'sys-mono' } });
    });

    test('restoreDeletedThemes surfaces 409 restore_collision and 404 expired trash errors, and commitDeletedThemes purges trash token', async () => {
        const h = createHarness({
            userDocs: [{ name: 'Harbor', custom_css: '/* h */' }],
        });

        const batch = await h.lifecycle.deleteUserThemes(['Harbor']);
        expect(h.serverTrashStore.has(batch.undoToken)).toBe(true);

        // Recreate target before undo -> 409 restore_collision
        h.serverUserStore.set('Harbor', { name: 'Harbor', custom_css: '/* recreated */' });
        await expect(h.lifecycle.restoreDeletedThemes(batch.undoToken, {
            deletedNames: batch.removed,
        })).rejects.toMatchObject({ status: 409, code: 'restore_collision' });

        // Commit purges token, subsequent restore fails with 404 trash_not_found
        await h.lifecycle.commitDeletedThemes(batch.undoToken);
        expect(h.serverTrashStore.has(batch.undoToken)).toBe(false);
        await expect(h.lifecycle.restoreDeletedThemes(batch.undoToken, {
            deletedNames: batch.removed,
        })).rejects.toMatchObject({ status: 404, code: 'trash_not_found' });
    });

    test('deleting the only remaining theme resets active state and captures fallback errors without hiding deletion', async () => {
        const emptyHarness = createHarness({
            userDocs: [{ name: 'OnlyOne', custom_css: '/* sole */' }],
            initialActive: { name: 'OnlyOne', source: 'user' },
        });
        const emptyResult = await emptyHarness.lifecycle.deleteUserTheme('OnlyOne');
        expect(emptyResult).toEqual({
            deleted: true,
            name: 'OnlyOne',
            wasActive: true,
            activeTheme: null,
            fallbackError: null,
        });
        expect(emptyHarness.powerUser.theme).toBe('');
        expect(emptyHarness.resetToNoTheme).toHaveBeenCalledTimes(1);

        const errorHarness = createHarness({
            userDocs: [
                { name: 'ActiveTheme', custom_css: '' },
                { name: 'BrokenFallback', custom_css: '' },
            ],
            initialActive: { name: 'ActiveTheme', source: 'user' },
            applyThemeFailNames: new Set(['BrokenFallback']),
        });
        const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const errResult = await errorHarness.lifecycle.deleteUserTheme('ActiveTheme');
            expect(errResult.deleted).toBe(true);
            expect(errResult.wasActive).toBe(true);
            expect(errResult.fallbackError).toBeInstanceOf(Error);
            expect(errResult.fallbackError.message).toContain('BrokenFallback');
            expect(errorHarness.resetToNoTheme).toHaveBeenCalledTimes(1);
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });
});
