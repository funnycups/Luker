/** @jest-environment jsdom */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    buildThemeDraftStoragePayload,
    createThemeManager,
    reconcileThemeDraft,
} from '../../public/scripts/theme-manager.js';
import {
    THEME_PALETTES_STORAGE_KEY,
    THEME_PALETTE_CURRENT_NAME_ID,
    THEME_PALETTE_ROW_ID,
    THEME_PALETTE_STRIP_ID,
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
    initThemeAppearance,
    rebindActiveThemeAppearanceKey,
    resetThemeAppearance,
    syncThemeAppearance,
} from '../../public/scripts/theme-appearance.js';
import {
    commitThemeTrashWithErrorReport,
    createThemeLifecycle,
    mountThemeRenameButton,
    syncThemeRenameButtonState,
} from '../../public/scripts/theme-lifecycle.js';
import { destroyLukerSelect, enhanceLukerSelect } from '../../public/scripts/lens-shared/select.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LENS_THEME = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'default/content/themes/Lens.json'), 'utf8'));

function mountThemeDom() {
    document.body.innerHTML = `
        <div id="UI-presets-block">
            <div class="flex-container flexnowrap alignitemscenter wide100p">
                <select id="themes"></select>
                <div id="ui-preset-update-button" class="menu_button margin0"></div>
                <div id="ui-preset-save-button" class="menu_button margin0"></div>
            </div>
            <div class="luker-us-theme-file-actions">
                <div id="ui-preset-delete-button" class="menu_button menu_button_icon margin0"></div>
            </div>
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
        <div id="customCSS_draft_notice" class="displayNone"></div>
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
    renameStatusByName = {},
    commitTrashStatus = null,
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

    const hashFn = (s) => `h:${String(s).length}:${s}`;
    let pendingDraftState = null;

    const syncDraftNoticeDom = () => {
        const notice = typeof document !== 'undefined' ? document.getElementById('customCSS_draft_notice') : null;
        if (!notice) return;
        const activeKey = themeManager.getActiveThemeKey() || powerUser.theme || '';
        const visible = Boolean(
            pendingDraftState
            && !themeManager.isActiveThemeBuiltin()
            && activeKey
            && pendingDraftState.themeKey === activeKey,
        );
        notice.classList.toggle('displayNone', !visible);
        if (visible) {
            notice.dataset.state = pendingDraftState.mode;
        } else {
            delete notice.dataset.state;
        }
    };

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
        onThemeDraftChanged: ({ themeKey, baseCss, draftCss, baseScalars, draftScalars, isDirty }) => {
            if (!themeKey) return;
            if (isDirty) {
                const payload = buildThemeDraftStoragePayload({
                    baseCss,
                    draftCss,
                    baseScalars,
                    draftScalars,
                    hashFn,
                });
                if (payload) {
                    cssDrafts.set(themeKey, payload);
                }
                pendingDraftState = {
                    mode: 'draft',
                    themeKey,
                    draftCss,
                    draftScalars: { ...draftScalars },
                };
            } else {
                cssDrafts.delete(themeKey);
                if (pendingDraftState?.themeKey === themeKey) {
                    pendingDraftState = null;
                }
            }
            syncDraftNoticeDom();
        },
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
            if (op?.path === '/power_user/theme' && (op.op === 'add' || op.op === 'replace')) {
                powerUser.theme = String(op.value ?? '');
                continue;
            }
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

    const clearPendingCssDraft = jest.fn((key) => {
        if (pendingDraftState?.themeKey === key) {
            pendingDraftState = null;
            syncDraftNoticeDom();
        }
    });
    const reconcileActiveDraft = jest.fn(() => {
        pendingDraftState = null;
        const activeTheme = themeManager.getActiveTheme();
        if (!activeTheme || themeManager.isActiveThemeBuiltin()) {
            syncDraftNoticeDom();
            return;
        }
        const themeKey = themeManager.getActiveThemeKey() || powerUser.theme || '';
        const savedDraft = cssDrafts.get(themeKey) ?? null;
        const result = reconcileThemeDraft({
            savedDraft,
            serverCss: themeManager.getActiveThemeBaseCss(),
            serverScalars: themeManager.getActiveThemeBaseScalars(),
            hashFn,
        });
        if (result.status === 'clear') {
            cssDrafts.delete(themeKey);
        } else if (result.status === 'draft') {
            themeManager.setThemeDraft({ css: result.draftCss, scalars: result.draftScalars }, { notify: false });
            pendingDraftState = {
                mode: 'draft',
                themeKey,
                draftCss: result.draftCss,
                draftScalars: { ...(result.draftScalars || {}) },
            };
        } else if (result.status === 'conflict') {
            pendingDraftState = {
                mode: 'conflict',
                themeKey,
                draftCss: result.draftCss,
                draftScalars: { ...(result.draftScalars || {}) },
            };
        }
        syncDraftNoticeDom();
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

        if (url === '/api/themes/rename') {
            const { oldName, newName } = body;
            const forcedStatus = renameStatusByName[oldName] || renameStatusByName[newName];
            if (forcedStatus) {
                return errJson({
                    error: forcedStatus === 503 ? 'Storage is currently read-only.' : `Forced rename error ${forcedStatus}`,
                    code: forcedStatus === 503 ? 'storage_read_only' : 'rename_failed',
                }, forcedStatus);
            }
            if (!serverUserStore.has(oldName)) {
                if (serverBuiltinStore.has(oldName)) {
                    return errJson({ error: 'Built-in themes are read-only.', code: 'builtin_theme_readonly' }, 403);
                }
                return errJson({ error: 'Theme not found.', code: 'not_found' }, 404);
            }
            if (serverUserStore.has(newName) || serverBuiltinStore.has(newName)) {
                return errJson({ error: 'Theme with that name already exists.', code: 'conflict' }, 409);
            }

            const existingDoc = JSON.parse(JSON.stringify(serverUserStore.get(oldName)));
            serverUserStore.delete(oldName);
            existingDoc.name = newName;
            serverUserStore.set(newName, existingDoc);

            const operations = [];
            if (serverSettings.power_user.theme === oldName) {
                serverSettings.power_user.theme = newName;
                operations.push({ op: 'replace', path: '/power_user/theme', value: newName });
            }
            if (Object.prototype.hasOwnProperty.call(serverSettings.power_user.theme_overrides || {}, oldName)) {
                const prevVal = serverSettings.power_user.theme_overrides[oldName];
                delete serverSettings.power_user.theme_overrides[oldName];
                serverSettings.power_user.theme_overrides[newName] = prevVal;
                operations.push(
                    { op: 'remove', path: `/power_user/theme_overrides/${encodePointer(oldName)}` },
                    { op: 'add', path: `/power_user/theme_overrides/${encodePointer(newName)}`, value: prevVal },
                );
            }

            return okJson({
                ok: true,
                oldName,
                newName,
                name: newName,
                settingsDelta: operations,
            });
        }

        if (url === '/api/trash/commit') {
            if (commitTrashStatus) {
                return errJson({
                    error: commitTrashStatus === 503 ? 'Storage is currently read-only.' : `Commit failed ${commitTrashStatus}`,
                    code: commitTrashStatus === 503 ? 'storage_read_only' : 'trash_request_failed',
                }, commitTrashStatus);
            }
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
        reconcileActiveDraft,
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
        reconcileActiveDraft,
        setPendingDraftKey: (k) => {
            pendingDraftState = k ? { mode: 'draft', themeKey: k } : null;
            syncDraftNoticeDom();
        },
        getPendingDraftKey: () => pendingDraftState?.themeKey ?? null,
        getPendingDraftState: () => pendingDraftState,
    };
}

describe('Theme lifecycle: list, atomic delete-batch, collision migration, and trash undo', () => {
    beforeEach(() => {
        const mediaQueryList = { matches: true, addEventListener: () => {}, removeEventListener: () => {} };
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: () => mediaQueryList,
        });
        initThemePalettes({
            onPaletteChange: null,
            translate: null,
            readSavedMode: null,
            writeSavedMode: null,
        });
        syncThemePalettes('', null, { notify: false });
        initThemeAppearance({
            getOverride: null,
            patchOverride: null,
            onUiFontChange: null,
            translate: null,
        });
        syncThemeAppearance('');
        localStorage.clear();
        document.documentElement.className = '';
        document.documentElement.style.cssText = '';
        delete document.documentElement.dataset.themePalette;
        mountThemeDom();
    });

    afterEach(() => {
        for (const selectEl of document.querySelectorAll('select')) {
            destroyLukerSelect(selectEl);
        }
        initThemePalettes({
            onPaletteChange: null,
            translate: null,
            readSavedMode: null,
            writeSavedMode: null,
        });
        syncThemePalettes('', null, { notify: false });
        initThemeAppearance({
            getOverride: null,
            patchOverride: null,
            onUiFontChange: null,
            translate: null,
        });
        syncThemeAppearance('');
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

    test('renameUserTheme atomically renames active and inactive user themes via POST /api/themes/rename, migrates overrides/drafts/palettes, and syncs #themes luker-select', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'Harbor', custom_css: '/* harbor css */' },
                { name: 'Sunset', custom_css: '/* sunset css */' },
            ],
            initialActive: { name: 'Harbor', source: 'user' },
            initialOverrides: {
                Harbor: { ui_font: { preset: 'sys-serif' }, palette: 'dusk' },
                Sunset: { ui_font: { preset: 'sys-mono' } },
            },
            initialDrafts: {
                Harbor: { baseHash: 'h1', draftCss: '/* unsaved harbor */', updatedAt: 10 },
            },
            initialPalettePrefs: {
                Harbor: 'dusk',
            },
        });
        h.setPendingDraftKey('Harbor');

        // Populate and enhance #themes to verify DOM option update + syncLukerSelect trigger sync
        const selectEl = /** @type {HTMLSelectElement} */ (document.getElementById('themes'));
        for (const entry of h.themeManager.listThemeEntries()) {
            const opt = document.createElement('option');
            opt.value = h.themeManager.getThemeKey(entry.name, entry.source);
            opt.dataset.themeName = entry.name;
            opt.dataset.themeSource = entry.source;
            opt.textContent = entry.name;
            opt.selected = entry.name === 'Harbor';
            selectEl.appendChild(opt);
        }
        enhanceLukerSelect(selectEl);
        expect(document.querySelector('.luker-select-trigger')?.textContent).toContain('Harbor');

        const result = await h.lifecycle.renameUserTheme('Harbor', 'Harbor Pro');

        expect(result).toEqual({
            renamed: true,
            oldName: 'Harbor',
            newName: 'Harbor Pro',
            name: 'Harbor Pro',
            wasActive: true,
            activeTheme: {
                name: 'Harbor Pro',
                source: 'user',
                builtin: false,
                key: 'Harbor Pro',
                active: true,
            },
        });

        const [url, init] = h.fetchFn.mock.calls[0];
        expect(url).toBe('/api/themes/rename');
        expect(init.headers['X-Idempotency-Key']).toEqual(expect.any(String));
        expect(JSON.parse(init.body)).toEqual({ oldName: 'Harbor', newName: 'Harbor Pro' });
        expect(h.flushPendingSettingsSave).toHaveBeenCalled();
        expect(h.reconcileServerSettingsDelta).toHaveBeenCalledWith(expect.any(Array));

        expect(h.themeManager.hasUserTheme('Harbor')).toBe(false);
        expect(h.themeManager.hasUserTheme('Harbor Pro')).toBe(true);
        expect(h.themeManager.getCachedTheme('Harbor Pro', 'user')?.custom_css).toBe('/* harbor css */');
        expect(h.powerUser.theme).toBe('Harbor Pro');
        expect(h.powerUser.theme_overrides['Harbor']).toBeUndefined();
        expect(h.powerUser.theme_overrides['Harbor Pro']).toEqual({ ui_font: { preset: 'sys-serif' }, palette: 'dusk' });
        expect(h.cssDrafts.has('Harbor')).toBe(false);
        expect(h.cssDrafts.get('Harbor Pro')?.draftCss).toBe('/* unsaved harbor */');
        expect(h.reconcileActiveDraft).toHaveBeenCalledTimes(1);
        expect(h.getPendingDraftKey()).toBe('Harbor Pro');
        expect(h.getPendingDraftState()).toEqual({
            mode: 'conflict',
            themeKey: 'Harbor Pro',
            draftCss: '/* unsaved harbor */',
            draftScalars: {},
        });
        expect(document.getElementById('customCSS_draft_notice')?.classList.contains('displayNone')).toBe(false);
        expect(document.getElementById('customCSS_draft_notice')?.dataset.state).toBe('conflict');
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))['Harbor Pro']).toBe('dusk');

        expect(h.renderSelect).toHaveBeenCalledWith('Harbor Pro', 'user');
        expect(selectEl.value).toBe('Harbor Pro');
        expect(Array.from(selectEl.options).map((o) => o.value)).toContain('Harbor Pro');
        expect(Array.from(selectEl.options).map((o) => o.value)).not.toContain('Harbor');
        expect(document.querySelector('.luker-select-trigger')?.textContent).toContain('Harbor Pro');

        // Also rename inactive user theme without switching active theme
        const inactiveRes = await h.lifecycle.renameUserTheme('Sunset', 'Twilight');
        expect(inactiveRes.wasActive).toBe(false);
        expect(h.powerUser.theme).toBe('Harbor Pro');
        expect(h.themeManager.hasUserTheme('Twilight')).toBe(true);
        expect(h.themeManager.hasUserTheme('Sunset')).toBe(false);
    });

    test('renameUserTheme rejects built-in system themes and preserves local state on 409/503 server errors', async () => {
        const h = createHarness({
            builtinDocs: [{ ...LENS_THEME, name: 'Lens' }],
            userDocs: [
                { name: 'Harbor', custom_css: '/* h */' },
                { name: 'TakenName', custom_css: '/* t */' },
            ],
            initialActive: { name: 'Harbor', source: 'user' },
            initialOverrides: { Harbor: { ui_font: { preset: 'sys-serif' } } },
            renameStatusByName: { ReadOnlyTarget: 503 },
        });

        await expect(h.lifecycle.renameUserTheme('', 'Valid')).rejects.toMatchObject({ code: 'invalid_args', status: 400 });
        await expect(h.lifecycle.renameUserTheme('Harbor', '   ')).rejects.toMatchObject({ code: 'invalid_args', status: 400 });
        await expect(h.lifecycle.renameUserTheme('Lens', 'Lens Custom')).rejects.toMatchObject({
            code: 'builtin_theme_readonly',
            status: 403,
        });
        expect(h.fetchFn).not.toHaveBeenCalled();

        await expect(h.lifecycle.renameUserTheme('Harbor', 'TakenName')).rejects.toMatchObject({ status: 409 });
        await expect(h.lifecycle.renameUserTheme('Harbor', 'ReadOnlyTarget')).rejects.toMatchObject({
            code: 'storage_read_only',
            status: 503,
        });

        expect(h.themeManager.hasUserTheme('Harbor')).toBe(true);
        expect(h.powerUser.theme).toBe('Harbor');
        expect(h.powerUser.theme_overrides.Harbor).toEqual({ ui_font: { preset: 'sys-serif' } });
    });

    test('mountThemeRenameButton mounts button next to theme bar, hides it for built-in themes, and commitThemeTrashWithErrorReport surfaces commit failures', async () => {
        const onRename = jest.fn();
        const btn = mountThemeRenameButton({
            doc: document,
            title: 'Rename',
            onRename,
        });

        expect(btn).not.toBeNull();
        expect(document.getElementById('ui-preset-rename-button')).toBe(btn);
        expect(btn.getAttribute('data-i18n')).toBe('[title]Rename');

        // Hidden when built-in theme is active
        syncThemeRenameButtonState({ editable: false, doc: document });
        expect(btn.hidden).toBe(true);
        expect(btn.classList.contains('disabled')).toBe(false);
        expect(btn.getAttribute('aria-disabled')).toBe('true');
        btn.click();
        expect(onRename).not.toHaveBeenCalled();

        // Visible and enabled when user theme is active
        syncThemeRenameButtonState({ editable: true, doc: document });
        expect(btn.hidden).toBe(false);
        expect(btn.classList.contains('disabled')).toBe(false);
        expect(btn.getAttribute('aria-disabled')).toBe('false');
        btn.click();
        expect(onRename).toHaveBeenCalledTimes(1);

        // Renaming an active user theme preserves unsaved skin scalar and CSS drafts in themeManager
        // AND rebuilds pendingThemeDraftState + #customCSS_draft_notice under the new theme key
        const draftHarness = createHarness({
            userDocs: [{ name: 'DraftedTheme', main_text_color: 'rgba(200, 200, 200, 1)', blur_strength: 6, custom_css: '/* base */' }],
            initialActive: { name: 'DraftedTheme', source: 'user' },
        });
        draftHarness.themeManager.installPowerUserProxies(draftHarness.powerUser);
        draftHarness.powerUser.main_text_color = 'rgba(255, 120, 80, 1)';
        draftHarness.powerUser.blur_strength = 14;
        draftHarness.powerUser.custom_css = '/* unsaved draft */';
        expect(draftHarness.themeManager.hasUnsavedThemeDraft()).toBe(true);
        expect(draftHarness.getPendingDraftKey()).toBe('DraftedTheme');
        expect(document.getElementById('customCSS_draft_notice')?.classList.contains('displayNone')).toBe(false);
        expect(document.getElementById('customCSS_draft_notice')?.dataset.state).toBe('draft');

        await draftHarness.lifecycle.renameUserTheme('DraftedTheme', 'DraftedTheme Renamed');
        expect(draftHarness.themeManager.hasUnsavedThemeDraft()).toBe(true);
        expect(draftHarness.powerUser.main_text_color).toBe('rgba(255, 120, 80, 1)');
        expect(draftHarness.powerUser.blur_strength).toBe(14);
        expect(draftHarness.powerUser.custom_css).toBe('/* unsaved draft */');
        expect(draftHarness.cssDrafts.has('DraftedTheme')).toBe(false);
        expect(draftHarness.cssDrafts.get('DraftedTheme Renamed')).toMatchObject({
            draftCss: '/* unsaved draft */',
            draftScalars: {
                main_text_color: 'rgba(255, 120, 80, 1)',
                blur_strength: 14,
            },
        });
        expect(draftHarness.getPendingDraftState()).toEqual({
            mode: 'draft',
            themeKey: 'DraftedTheme Renamed',
            draftCss: '/* unsaved draft */',
            draftScalars: {
                main_text_color: 'rgba(255, 120, 80, 1)',
                blur_strength: 14,
            },
        });
        expect(document.getElementById('customCSS_draft_notice')?.classList.contains('displayNone')).toBe(false);
        expect(document.getElementById('customCSS_draft_notice')?.dataset.state).toBe('draft');

        // Trash commit errors are logged with console.error and surfaced via toastr.error instead of swallowed
        const h = createHarness({
            userDocs: [{ name: 'Harbor', custom_css: '/* h */' }],
            commitTrashStatus: 503,
        });
        const batch = await h.lifecycle.deleteUserThemes(['Harbor'], { undoable: true });
        const mockToastr = { error: jest.fn() };
        const mockLogger = { error: jest.fn() };

        await commitThemeTrashWithErrorReport(h.lifecycle, batch.undoToken, {
            toastrImpl: mockToastr,
            readOnlyMessage: 'Storage is currently read-only.',
            logger: mockLogger,
        });

        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockToastr.error).toHaveBeenCalledWith('Storage is currently read-only.');
    });
});
