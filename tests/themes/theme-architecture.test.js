import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { router as themesRouter } from '../../src/endpoints/themes.js';
import { router as settingsRouter } from '../../src/endpoints/settings.js';
import { getNamedDocRepo, getSettingsRepo } from '../../src/storage/index.js';
import { createThemeManager } from '../../public/scripts/theme-manager.js';
import {
    HISTORICALLY_SEEDED_BUILTIN_THEMES,
    RETIRED_THEME_PREFERENCE_KEYS,
    THEME_LAYOUT_DEFAULT_KEYS,
    THEME_SKIN_SCALAR_KEYS,
    getBuiltinTheme,
    getBuiltinThemeStylesheetText,
    isBuiltinThemeName,
    isHistoricallySeededBuiltinTheme,
    isUnmodifiedLegacyBuiltinTheme,
    listBuiltinThemeNames,
    listBuiltinThemes,
    stripInternalThemeFields,
} from '../../src/themes/builtin-themes.js';
import {
    THEME_POWER_USER_KEYS,
    ensureLegacyThemesMigrated,
    invalidateLegacyThemeMigration,
    stripCustomSuffix,
} from '../../src/themes/theme-migration.js';
import { runAfterReconcile } from '../../src/sync/pipeline/sync-hooks.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const LENS_CSS = fs.readFileSync(path.join(REPO_ROOT, 'public/css/themes/lens.css'), 'utf8');

function createFakeDocument() {
    const children = [];
    const byId = new Map();
    const head = {
        get children() {
            return children;
        },
        appendChild(el) {
            const idx = children.indexOf(el);
            if (idx !== -1) children.splice(idx, 1);
            children.push(el);
            if (el.id) byId.set(el.id, el);
            return el;
        },
        insertBefore(el, ref) {
            const existingIdx = children.indexOf(el);
            if (existingIdx !== -1) children.splice(existingIdx, 1);
            const refIdx = children.indexOf(ref);
            if (refIdx === -1) {
                children.push(el);
            } else {
                children.splice(refIdx, 0, el);
            }
            if (el.id) byId.set(el.id, el);
            return el;
        },
    };

    return {
        head,
        getElementById(id) {
            return byId.get(id) ?? null;
        },
        createElement(tag) {
            const attrs = new Map();
            const listeners = new Map();
            const el = {
                tagName: tag.toUpperCase(),
                textContent: '',
                get id() { return attrs.get('id') || ''; },
                get nextSibling() {
                    const idx = children.indexOf(el);
                    return idx !== -1 && idx + 1 < children.length ? children[idx + 1] : null;
                },
                setAttribute(k, v) {
                    attrs.set(k, String(v));
                    if (k === 'id' && children.includes(el)) {
                        byId.set(String(v), el);
                    }
                },
                getAttribute(k) {
                    return attrs.get(k) ?? null;
                },
                addEventListener(type, fn) {
                    if (!listeners.has(type)) listeners.set(type, []);
                    listeners.get(type).push(fn);
                },
                dispatchEvent(type) {
                    for (const fn of listeners.get(type) || []) fn();
                },
                remove() {
                    const idx = children.indexOf(el);
                    if (idx !== -1) children.splice(idx, 1);
                    if (el.id && byId.get(el.id) === el) byId.delete(el.id);
                },
            };
            return el;
        },
    };
}

describe.each(ENDPOINT_HARNESSES)('Theme API built-in hosting, patch, and legacy migration on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use('/api/themes', themesRouter);
                app.use('/api/settings', settingsRouter);
            },
        });
    });

    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('serves built-in themes read-only, rejects overwrite/patch/delete, and supports user /patch', async () => {
        expect(isBuiltinThemeName('Lens')).toBe(true);
        expect(listBuiltinThemeNames()).toEqual(expect.arrayContaining(['Azure', 'Dark Lite', 'Lens']));
        expect(getBuiltinThemeStylesheetText(getBuiltinTheme('Lens'))).toBe(LENS_CSS);

        // Built-in theme list is served without anything seeded in NamedDocRepo
        const listRes = await request(harness.server)
            .get('/api/themes/list')
            .query({ account: harness.handle })
            .expect(200);
        expect(listRes.body.builtin).toEqual(listBuiltinThemeNames());
        expect(listRes.body.user).toEqual([]);
        expect(listRes.body.names).toEqual(listBuiltinThemeNames());

        // Built-in theme rejects save, patch, and delete with 403
        await request(harness.server)
            .post('/api/themes/save')
            .send({ name: 'Lens', custom_css: 'body{}' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));
        await request(harness.server)
            .post('/api/themes/patch')
            .send({ name: 'Dark Lite', patch: { custom_css: 'body{}' } })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));
        await request(harness.server)
            .post('/api/themes/delete')
            .send({ name: 'Lens' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));

        // User theme strips internal built-in metadata on save and supports /patch
        await request(harness.server)
            .post('/api/themes/save')
            .send({
                name: 'MyFork',
                builtin: true,
                builtin_stylesheet: 'css/themes/lens.css',
                source: 'user',
                _summary: true,
                main_text_color: '#fff',
                custom_css: 'body { color: #fff; }',
            })
            .expect(200);

        const listAfterSave = await request(harness.server)
            .get('/api/themes/list')
            .query({ account: harness.handle })
            .expect(200);
        expect(listAfterSave.body.user).toEqual(['MyFork']);
        expect(listAfterSave.body.names).toContain('MyFork');

        const savedDoc = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'MyFork' })
            .expect(200);
        expect(savedDoc.body.builtin).toBeUndefined();
        expect(savedDoc.body.builtin_stylesheet).toBeUndefined();
        expect(savedDoc.body.source).toBeUndefined();
        expect(savedDoc.body._summary).toBeUndefined();
        expect(savedDoc.body.main_text_color).toBe('#fff');

        const patchRes = await request(harness.server)
            .post('/api/themes/patch')
            .send({
                name: 'MyFork',
                patch: {
                    custom_css: 'body { color: #0f0; }',
                    builtin: true,
                    builtin_stylesheet: 'css/themes/lens.css',
                    source: 'builtin',
                    _summary: true,
                },
            })
            .expect(200);
        expect(patchRes.body.ok).toBe(true);
        expect(patchRes.body.theme.custom_css).toBe('body { color: #0f0; }');
        expect(patchRes.body.theme.main_text_color).toBe('#fff');
        expect(patchRes.body.theme.builtin).toBeUndefined();
        expect(patchRes.body.theme.builtin_stylesheet).toBeUndefined();
        expect(patchRes.body.theme.source).toBeUndefined();
        expect(patchRes.body.theme._summary).toBeUndefined();

        const afterPatch = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'MyFork' })
            .expect(200);
        expect(afterPatch.body.custom_css).toBe('body { color: #0f0; }');
        expect(afterPatch.body.main_text_color).toBe('#fff');
    });

    test('/api/settings/bootstrap returns lightweight summaries for unselected themes and full doc for selected theme', async () => {
        await getNamedDocRepo().save(harness.handle, 'themes', 'HeavyUnused', {
            name: 'HeavyUnused',
            custom_css: 'x'.repeat(20000),
        });
        await getNamedDocRepo().save(harness.handle, 'themes', 'ActiveCustom', {
            name: 'ActiveCustom',
            custom_css: 'body { background: black; }',
        });
        await getSettingsRepo().save(harness.handle, {
            power_user: { theme: 'ActiveCustom' },
        });

        const res = await request(harness.server)
            .post('/api/settings/bootstrap')
            .send({})
            .expect(200);

        const unused = res.body.themes.find(t => t.name === 'HeavyUnused');
        const active = res.body.themes.find(t => t.name === 'ActiveCustom');
        expect(unused).toEqual({ name: 'HeavyUnused', source: 'user', builtin: false, _summary: true });
        expect(unused.custom_css).toBeUndefined();
        expect(active.custom_css).toBe('body { background: black; }');
        expect(active.source).toBe('user');
        expect(active.builtin).toBe(false);
        expect(res.body.theme_directory).toEqual({
            names: expect.arrayContaining(['ActiveCustom', 'HeavyUnused', ...listBuiltinThemeNames()]),
            builtin: listBuiltinThemeNames(),
            user: ['ActiveCustom', 'HeavyUnused'],
        });
    });

    test('migration cleans up unmodified legacy Lens seed and settings custom_css while preserving Lens active', async () => {
        const builtinLens = getBuiltinTheme('Lens');
        const legacyPalettes = { ...builtinLens.palettes, default: 'night' };
        const legacySeededLens = { ...builtinLens, custom_css: LENS_CSS, palettes: legacyPalettes };
        delete legacySeededLens.builtin;
        delete legacySeededLens.builtin_stylesheet;

        await getNamedDocRepo().save(harness.handle, 'themes', 'Lens', legacySeededLens);
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Lens',
                custom_css: LENS_CSS,
                palettes: legacyPalettes,
                font_scale: 1.05,
            },
        });

        await ensureLegacyThemesMigrated(harness.handle);

        // Old seeded Lens doc is removed from user repo; built-in Lens takes over cleanly
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Lens')).toBeNull();
        const settings = await getSettingsRepo().get(harness.handle);
        expect(settings.power_user.theme).toBe('Lens');
        expect(settings.power_user.font_scale).toBe(1.05);
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'custom_css')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'palettes')).toBe(false);
    });

    test('migration preserves user custom CSS written directly on built-in Dark Lite as an independent theme without leaking global preferences', async () => {
        const builtinDarkLite = getBuiltinTheme('Dark Lite');
        const legacySeededDarkLite = { ...builtinDarkLite, blur_strength: 10, fast_ui_mode: true, chat_width: 50 };
        delete legacySeededDarkLite.builtin;
        await getNamedDocRepo().save(harness.handle, 'themes', 'Dark Lite', legacySeededDarkLite);
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Dark Lite',
                custom_css: '#chat { border: 2px solid magenta; }',
                shadow_width: 4,
                chat_width: 68,
            },
        });

        await ensureLegacyThemesMigrated(harness.handle);

        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite')).toBeNull();
        const settings = await getSettingsRepo().get(harness.handle);
        expect(settings.power_user.theme).toBe('Dark Lite (Custom)');
        expect(settings.power_user.chat_width).toBe(68);
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'custom_css')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'shadow_width')).toBe(false);

        const migratedTheme = await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite (Custom)');
        expect(migratedTheme).not.toBeNull();
        expect(migratedTheme.custom_css).toBe('#chat { border: 2px solid magenta; }');
        expect(migratedTheme.shadow_width).toBe(4);
        expect(migratedTheme.chat_width).toBeUndefined();
        expect(migratedTheme.builtin).toBeUndefined();
        expect(migratedTheme.builtin_stylesheet).toBeUndefined();
    });

    test('migration keeps user-modified seeded Lens theme in place under original name without forced rename or double-stacking', async () => {
        const builtinLens = getBuiltinTheme('Lens');
        const modifiedLensCss = `${LENS_CSS}\n/* user tweak */\n#chat { letter-spacing: 0.5px; }`;
        const modifiedLens = { ...builtinLens, custom_css: modifiedLensCss };
        delete modifiedLens.builtin;
        delete modifiedLens.builtin_stylesheet;

        await getNamedDocRepo().save(harness.handle, 'themes', 'Lens', modifiedLens);
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Lens',
                custom_css: modifiedLensCss,
                palettes: builtinLens.palettes,
            },
        });

        await ensureLegacyThemesMigrated(harness.handle);

        const settings = await getSettingsRepo().get(harness.handle);
        expect(settings.power_user.theme).toBe('Lens');
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'custom_css')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'palettes')).toBe(false);
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Lens (Custom)')).toBeNull();

        const preserved = await getNamedDocRepo().get(harness.handle, 'themes', 'Lens');
        expect(preserved).not.toBeNull();
        expect(preserved.custom_css).toBe(modifiedLensCss);
        expect(preserved.builtin_stylesheet).toBeUndefined();
        expect(preserved.palettes?.default).toBe('auto');

        // Default GET prefers the user copy; ?source=builtin exposes the read-only built-in
        const userGet = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens' })
            .expect(200);
        expect(userGet.body.custom_css).toBe(modifiedLensCss);
        expect(userGet.body.builtin_stylesheet).toBeUndefined();

        const builtinGet = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens', source: 'builtin' })
            .expect(200);
        expect(builtinGet.body.builtin).toBe(true);
        expect(builtinGet.body.builtin_stylesheet).toBe('css/themes/lens.css');
    });

    test('migration strips duplicate power_user.custom_css for external themes without creating extra copies', async () => {
        await getNamedDocRepo().save(harness.handle, 'themes', 'ExternalOne', {
            name: 'ExternalOne',
            custom_css: 'body { font-size: 17px; }',
        });
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'ExternalOne',
                custom_css: 'body { font-size: 17px; }',
            },
        });

        await ensureLegacyThemesMigrated(harness.handle);

        const settings = await getSettingsRepo().get(harness.handle);
        expect(settings.power_user.theme).toBe('ExternalOne');
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'custom_css')).toBe(false);
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'ExternalOne (Custom)')).toBeNull();

        // Invalidation allows re-running migration if a legacy archive is restored later
        invalidateLegacyThemeMigration(harness.handle);
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'ExternalOne',
                custom_css: 'body { font-size: 19px; }',
            },
        });
        await ensureLegacyThemesMigrated(harness.handle);
        const afterRestore = await getSettingsRepo().get(harness.handle);
        expect(afterRestore.power_user.theme).toBe('ExternalOne (Custom)');
    });

    test('migration preserves customized power_user.palettes even when custom_css is empty or unchanged shipped Lens CSS', async () => {
        const customPalettes = {
            default: 'amber',
            items: [{ id: 'amber', label: 'Amber', title: 'Amber' }],
        };
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Lens',
                custom_css: '',
                palettes: customPalettes,
            },
        });

        await ensureLegacyThemesMigrated(harness.handle);

        const settings = await getSettingsRepo().get(harness.handle);
        expect(settings.power_user.theme).toBe('Lens (Custom)');
        expect(Object.prototype.hasOwnProperty.call(settings.power_user, 'palettes')).toBe(false);
        const migrated = await getNamedDocRepo().get(harness.handle, 'themes', 'Lens (Custom)');
        expect(migrated).not.toBeNull();
        expect(migrated.palettes).toEqual(customPalettes);
        expect(migrated.custom_css).toBe(LENS_CSS);
    });

    test('POST /api/themes/delete rejects unsafe repository names with HTTP 400 and GET /api/themes/get returns 404', async () => {
        await request(harness.server)
            .post('/api/themes/delete')
            .send({ name: '../escape' })
            .expect(400);

        await request(harness.server)
            .get('/api/themes/get')
            .query({ name: '../escape' })
            .expect(404);
    });

    test('POST /api/themes/patch returns 422 on corrupt theme JSON instead of 404', async () => {
        if (mode === 'fs') {
            fs.writeFileSync(path.join(harness.dirs.themes, 'BrokenTheme.json'), '{invalid-json', 'utf8');
        } else if (mode === 'sqlite') {
            harness.engine._dbFor(harness.handle)
                .prepare('INSERT INTO named_docs (handle, bucket, name, doc, updated_at) VALUES (?, ?, ?, ?, ?)')
                .run(harness.handle, 'themes', 'BrokenTheme', '{invalid-json', Date.now());
        } else {
            return;
        }

        const res = await request(harness.server)
            .post('/api/themes/patch')
            .send({ name: 'BrokenTheme', patch: { custom_css: 'body{}' } })
            .expect(422);
        expect(res.body.code).toBe('invalid_resource');
    });

    test('migration leaves shadowed themes intact and does not poison memoized cache when settings JSON is corrupt', async () => {
        if (mode !== 'fs' && mode !== 'sqlite') {
            return;
        }
        const builtinLens = getBuiltinTheme('Lens');
        const modifiedLens = { ...builtinLens, custom_css: `${LENS_CSS}\n/* custom */` };
        delete modifiedLens.builtin;
        delete modifiedLens.builtin_stylesheet;
        await getNamedDocRepo().save(harness.handle, 'themes', 'Lens', modifiedLens);
        if (mode === 'fs') {
            fs.writeFileSync(path.join(harness.dirs.root, 'settings.json'), '{corrupt-settings', 'utf8');
        } else {
            const db = harness.engine._dbFor(harness.handle);
            db.prepare('INSERT OR REPLACE INTO settings (handle, updated_at) VALUES (?, ?)')
                .run(harness.handle, Date.now());
            db.prepare('DELETE FROM settings_entries WHERE handle = ?').run(harness.handle);
            db.prepare('INSERT INTO settings_entries (handle, section, entry_key, doc) VALUES (?, ?, ?, ?)')
                .run(harness.handle, '', 'broken', '{corrupt-settings');
        }

        await ensureLegacyThemesMigrated(harness.handle);
        // Shadowed theme must NOT have been deleted while settings was unreadable
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Lens')).not.toBeNull();

        // Repair settings and re-run without manual invalidation: migration must run and complete
        await getSettingsRepo().save(harness.handle, {
            power_user: { theme: 'Lens', custom_css: `${LENS_CSS}\n/* custom */` },
        });
        await ensureLegacyThemesMigrated(harness.handle);
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Lens')).not.toBeNull();
        const repaired = await getSettingsRepo().get(harness.handle);
        expect(repaired.power_user.theme).toBe('Lens');
        expect(Object.prototype.hasOwnProperty.call(repaired.power_user, 'custom_css')).toBe(false);
    });

    test('supports same-name user and built-in coexistence with user-first reads, explicit source disambiguation, and safe user deletion', async () => {
        const userLensCss = '/* my personal Lens */\nbody { border-top: 2px solid cyan; }';
        await getNamedDocRepo().save(harness.handle, 'themes', 'Lens', {
            name: 'Lens',
            custom_css: userLensCss,
            chat_width: 66,
        });
        await getSettingsRepo().save(harness.handle, {
            power_user: { theme: 'Lens' },
        });

        // /list exposes both user and builtin arrays while keeping deduplicated names union
        const listRes = await request(harness.server)
            .get('/api/themes/list')
            .query({ account: harness.handle })
            .expect(200);
        expect(listRes.body.user).toContain('Lens');
        expect(listRes.body.builtin).toContain('Lens');
        expect(listRes.body.names.filter(n => n === 'Lens')).toHaveLength(1);

        // /get defaults to user copy, honors explicit ?source=user|builtin, and rejects invalid source
        const defaultGet = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens' })
            .expect(200);
        expect(defaultGet.body.custom_css).toBe(userLensCss);
        expect(defaultGet.body.builtin).toBeUndefined();

        const userGet = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens', source: 'user' })
            .expect(200);
        expect(userGet.body.custom_css).toBe(userLensCss);

        const builtinGet = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens', source: 'builtin' })
            .expect(200);
        expect(builtinGet.body.builtin).toBe(true);
        expect(builtinGet.body.builtin_stylesheet).toBe('css/themes/lens.css');

        await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens', source: 'invalid' })
            .expect(400)
            .expect(({ body }) => expect(body.code).toBe('invalid_args'));

        // /api/settings/get exposes both user and built-in Lens entries (user before built-in)
        const settingsGet = await request(harness.server)
            .post('/api/settings/get')
            .send({})
            .expect(200);
        const lensEntries = settingsGet.body.themes.filter(t => t.name === 'Lens');
        expect(lensEntries).toHaveLength(2);
        expect(lensEntries[0].source).toBe('user');
        expect(lensEntries[0].builtin).toBe(false);
        expect(lensEntries[0].custom_css).toBe(userLensCss);
        expect(lensEntries[1].source).toBe('builtin');
        expect(lensEntries[1].builtin).toBe(true);
        expect(settingsGet.body.theme_directory.user).toContain('Lens');
        expect(settingsGet.body.theme_directory.builtin).toContain('Lens');

        // /api/settings/bootstrap defaults to hydrating user Lens and summarizing built-in Lens
        const bootUser = await request(harness.server)
            .post('/api/settings/bootstrap')
            .send({})
            .expect(200);
        const bootUserLens = bootUser.body.themes.filter(t => t.name === 'Lens');
        expect(bootUserLens).toHaveLength(2);
        expect(bootUserLens.find(t => t.source === 'user').custom_css).toBe(userLensCss);
        expect(bootUserLens.find(t => t.source === 'builtin')).toEqual({
            name: 'Lens',
            source: 'builtin',
            builtin: true,
            _summary: true,
        });

        // Setting power_user.theme_source = 'builtin' hydrates built-in Lens and summarizes user Lens
        await getSettingsRepo().save(harness.handle, {
            power_user: { theme: 'Lens', theme_source: 'builtin' },
        });
        const bootBuiltin = await request(harness.server)
            .post('/api/settings/bootstrap')
            .send({})
            .expect(200);
        const bootBuiltinLens = bootBuiltin.body.themes.filter(t => t.name === 'Lens');
        expect(bootBuiltinLens).toHaveLength(2);
        expect(bootBuiltinLens.find(t => t.source === 'user')).toEqual({
            name: 'Lens',
            source: 'user',
            builtin: false,
            _summary: true,
        });
        expect(bootBuiltinLens.find(t => t.source === 'builtin').builtin_stylesheet).toBe('css/themes/lens.css');

        // /save and /patch reject source: 'builtin' but allow updating the existing user copy
        await request(harness.server)
            .post('/api/themes/save')
            .send({ name: 'Lens', source: 'builtin', custom_css: 'body{}' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));
        await request(harness.server)
            .post('/api/themes/save')
            .send({ name: 'Lens', custom_css: 'body { color: lime; }', chat_width: 70 })
            .expect(200);
        await request(harness.server)
            .post('/api/themes/patch')
            .send({ name: 'Lens', source: 'builtin', patch: { custom_css: 'body{}' } })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));
        const patchedUser = await request(harness.server)
            .post('/api/themes/patch')
            .send({ name: 'Lens', patch: { custom_css: 'body { color: gold; }' } })
            .expect(200);
        expect(patchedUser.body.theme.custom_css).toBe('body { color: gold; }');
        expect(patchedUser.body.theme.chat_width).toBe(70);

        // /delete rejects source: 'builtin', deletes user copy, and cleanly re-exposes built-in Lens
        await request(harness.server)
            .post('/api/themes/delete')
            .send({ name: 'Lens', source: 'builtin' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));
        await request(harness.server)
            .post('/api/themes/delete')
            .send({ name: 'Lens' })
            .expect(200);

        const afterDeleteDefault = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens' })
            .expect(200);
        expect(afterDeleteDefault.body.builtin).toBe(true);
        expect(afterDeleteDefault.body.builtin_stylesheet).toBe('css/themes/lens.css');

        await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'Lens', source: 'user' })
            .expect(404);

        // Once the user copy is removed, built-in Lens is read-only again
        await request(harness.server)
            .post('/api/themes/save')
            .send({ name: 'Lens', custom_css: 'body{}' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));
        await request(harness.server)
            .post('/api/themes/delete')
            .send({ name: 'Lens' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('builtin_theme_readonly'));

        // Stale power_user.theme_source = 'user' falls back cleanly to built-in Lens in /api/settings/bootstrap
        await getSettingsRepo().save(harness.handle, {
            power_user: { theme: 'Lens', theme_source: 'user' },
        });
        const bootFallback = await request(harness.server)
            .post('/api/settings/bootstrap')
            .send({})
            .expect(200);
        const fallbackLens = bootFallback.body.themes.filter(t => t.name === 'Lens');
        expect(fallbackLens).toHaveLength(1);
        expect(fallbackLens[0].source).toBe('builtin');
        expect(fallbackLens[0].builtin).toBe(true);
        expect(fallbackLens[0].builtin_stylesheet).toBe('css/themes/lens.css');
        expect(fallbackLens[0]._summary).toBeUndefined();
    });

    test('user theme reads strip dirty internal metadata fields on /api/themes/get and /api/settings/get', async () => {
        await getNamedDocRepo().save(harness.handle, 'themes', 'DirtyUserTheme', {
            name: 'DirtyUserTheme',
            custom_css: 'body { color: orange; }',
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
            source: 'builtin',
            _summary: true,
        });
        await getSettingsRepo().save(harness.handle, { power_user: { theme: 'DirtyUserTheme' } });

        const getRes = await request(harness.server)
            .get('/api/themes/get')
            .query({ account: harness.handle, name: 'DirtyUserTheme' })
            .expect(200);
        expect(getRes.body.custom_css).toBe('body { color: orange; }');
        expect(getRes.body.builtin).toBeUndefined();
        expect(getRes.body.builtin_stylesheet).toBeUndefined();
        expect(getRes.body.source).toBeUndefined();
        expect(getRes.body._summary).toBeUndefined();

        const settingsRes = await request(harness.server)
            .post('/api/settings/get')
            .send({})
            .expect(200);
        const dirtyEntry = settingsRes.body.themes.find(t => t.name === 'DirtyUserTheme');
        expect(dirtyEntry).toEqual({
            name: 'DirtyUserTheme',
            custom_css: 'body { color: orange; }',
        });
    });

    test('historically seeded allowlist protects newly added built-ins and stripInternalThemeFields removes all internal metadata', () => {
        expect([...HISTORICALLY_SEEDED_BUILTIN_THEMES].sort()).toEqual([
            'Azure',
            'Cappuccino',
            'Celestial Macaron',
            'Dark Lite',
            'Dark V 1.0',
            'Lens',
        ]);
        expect(isHistoricallySeededBuiltinTheme('Lens')).toBe(true);
        expect(isHistoricallySeededBuiltinTheme('FutureCommunityTheme')).toBe(false);

        const stripped = stripInternalThemeFields({
            name: 'CommunityTheme',
            builtin: true,
            builtin_stylesheet: 'css/themes/community.css',
            source: 'builtin',
            _summary: true,
            custom_css: 'body { color: pink; }',
            custom_meta: { author: 'community' },
        });
        expect(stripped).toEqual({
            name: 'CommunityTheme',
            custom_css: 'body { color: pink; }',
            custom_meta: { author: 'community' },
        });
    });

    test('migration deduplicates repeated legacy restores by content and prevents nested (Custom) suffixes', async () => {
        expect(stripCustomSuffix('Lens (Custom) (Custom 2)')).toBe('Lens');
        expect(stripCustomSuffix('Dark Lite (Custom)')).toBe('Dark Lite');
        expect(stripCustomSuffix('Plain')).toBe('Plain');

        const legacySnapshotA = {
            power_user: {
                theme: 'Dark Lite',
                custom_css: '#chat { border: 1px solid teal; }',
                chat_width: 62,
            },
        };

        // First migration creates "Dark Lite (Custom)"
        await getSettingsRepo().save(harness.handle, legacySnapshotA);
        await ensureLegacyThemesMigrated(harness.handle);
        expect((await getSettingsRepo().get(harness.handle)).power_user.theme).toBe('Dark Lite (Custom)');
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite (Custom)')).not.toBeNull();

        // Restoring the exact same legacy settings snapshot reuses "Dark Lite (Custom)" instead of creating "(Custom 2)"
        await getSettingsRepo().save(harness.handle, legacySnapshotA);
        invalidateLegacyThemeMigration(harness.handle);
        await ensureLegacyThemesMigrated(harness.handle);
        expect((await getSettingsRepo().get(harness.handle)).power_user.theme).toBe('Dark Lite (Custom)');
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite (Custom 2)')).toBeNull();

        // A distinct legacy edit rooted at "Dark Lite (Custom)" produces "Dark Lite (Custom 2)", never "(Custom) (Custom)"
        const legacySnapshotB = {
            power_user: {
                theme: 'Dark Lite (Custom)',
                custom_css: '#chat { border: 1px solid coral; }',
                chat_width: 62,
            },
        };
        await getSettingsRepo().save(harness.handle, legacySnapshotB);
        invalidateLegacyThemeMigration(harness.handle);
        await ensureLegacyThemesMigrated(harness.handle);
        expect((await getSettingsRepo().get(harness.handle)).power_user.theme).toBe('Dark Lite (Custom 2)');
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite (Custom) (Custom)')).toBeNull();
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite (Custom 2)')).not.toBeNull();

        // Restoring snapshot B again reuses "Dark Lite (Custom 2)" instead of creating "(Custom 3)"
        await getSettingsRepo().save(harness.handle, legacySnapshotB);
        invalidateLegacyThemeMigration(harness.handle);
        await ensureLegacyThemesMigrated(harness.handle);
        expect((await getSettingsRepo().get(harness.handle)).power_user.theme).toBe('Dark Lite (Custom 2)');
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Dark Lite (Custom 3)')).toBeNull();

        // Case-insensitive match reuses an existing "(custom)" variant instead of duplicating it
        const azureBuiltin = stripInternalThemeFields(getBuiltinTheme('Azure'));
        await getNamedDocRepo().save(harness.handle, 'themes', 'Azure (custom)', {
            ...azureBuiltin,
            name: 'Azure (custom)',
            custom_css: '#chat { border: 1px solid indigo; }',
        });
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Azure',
                custom_css: '#chat { border: 1px solid indigo; }',
                chat_width: 62,
            },
        });
        invalidateLegacyThemeMigration(harness.handle);
        await ensureLegacyThemesMigrated(harness.handle);
        expect((await getSettingsRepo().get(harness.handle)).power_user.theme).toBe('Azure (custom)');
        expect((await getSettingsRepo().get(harness.handle)).power_user.chat_width).toBe(62);
        const azureNames = (await getNamedDocRepo().list(harness.handle, 'themes'))
            .map(e => e.key.name)
            .filter(n => n.toLowerCase().startsWith('azure'));
        expect(azureNames).toEqual(['Azure (custom)']);
    });

    test('cleans historical 37-field built-in seeds and migrates residual settings.json skin scalars and layout overrides once', async () => {
        // 1. Seed all 6 historical 37-field built-in themes (including Dark Lite blur_strength: 10)
        for (const builtin of listBuiltinThemes()) {
            const legacySeed = {
                ...stripInternalThemeFields(builtin),
                font_scale: 1,
                chat_width: 55,
                fast_ui_mode: builtin.name === 'Dark Lite',
                reduced_motion: builtin.name === 'Lens',
                enableZenSliders: builtin.name === 'Dark Lite' ? '' : false,
                enableLabMode: builtin.name === 'Dark Lite' ? '' : false,
                custom_css: builtin.name === 'Lens' ? LENS_CSS : '',
            };
            if (builtin.name === 'Dark Lite') {
                legacySeed.blur_strength = 10;
            }
            expect(isUnmodifiedLegacyBuiltinTheme(builtin.name, legacySeed)).toBe(true);
            await getNamedDocRepo().save(harness.handle, 'themes', builtin.name, legacySeed);
        }

        // Modifying a real skin scalar on a historical seed keeps it recognized as user-modified
        const modifiedDarkLite = {
            ...stripInternalThemeFields(getBuiltinTheme('Dark Lite')),
            blur_strength: 6,
            font_scale: 1,
        };
        expect(isUnmodifiedLegacyBuiltinTheme('Dark Lite', modifiedDarkLite)).toBe(false);

        // 2. Migrate legacy settings.json when a user custom theme is active:
        //    - residual skin scalar edits merge into user theme doc
        //    - differing chat_display / avatar_style move into power_user.theme_overrides[activeThemeKey]
        //    - matching layout values stay omitted (sparse)
        //    - legacy chat_display === 2 preserves click_to_edit = true
        //    - all 15 theme keys are physically deleted from settings.json power_user
        await getNamedDocRepo().save(harness.handle, 'themes', 'StudioUser', {
            name: 'StudioUser',
            main_text_color: 'rgba(200, 200, 200, 1)',
            blur_strength: 4,
            shadow_width: 1,
            noShadows: false,
            chat_display: 1,
            avatar_style: 3,
            font_scale: 0.92,
            chat_width: 48,
            fast_ui_mode: true,
            custom_css: 'body { color: #ccc; }',
        });
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'StudioUser',
                main_text_color: 'rgba(250, 240, 220, 1)',
                blur_strength: 9,
                shadow_width: 1,
                noShadows: true,
                chat_display: 2,
                avatar_style: 3,
                font_scale: 1.15,
                chat_width: 64,
                reduced_motion: true,
            },
        });

        await ensureLegacyThemesMigrated(harness.handle);

        for (const builtinName of listBuiltinThemeNames()) {
            expect(await getNamedDocRepo().get(harness.handle, 'themes', builtinName)).toBeNull();
        }

        const updatedUserDoc = await getNamedDocRepo().get(harness.handle, 'themes', 'StudioUser');
        expect(updatedUserDoc).toEqual({
            name: 'StudioUser',
            main_text_color: 'rgba(250, 240, 220, 1)',
            blur_strength: 9,
            shadow_width: 1,
            noShadows: true,
            chat_display: 1,
            avatar_style: 3,
            custom_css: 'body { color: #ccc; }',
        });

        const migratedSettings = await getSettingsRepo().get(harness.handle);
        expect(migratedSettings.power_user.font_scale).toBe(1.15);
        expect(migratedSettings.power_user.chat_width).toBe(64);
        expect(migratedSettings.power_user.reduced_motion).toBe(true);
        expect(migratedSettings.power_user.click_to_edit).toBe(true);
        expect(migratedSettings.power_user.theme_overrides).toEqual({
            StudioUser: {
                chat_display: 2,
            },
        });
        for (const removedKey of THEME_POWER_USER_KEYS) {
            expect(Object.prototype.hasOwnProperty.call(migratedSettings.power_user, removedKey)).toBe(false);
        }

        // 3. Built-in active theme with legacy chat_display override migrates into theme_overrides[Lens] without touching built-in doc
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Lens',
                main_text_color: 'rgba(255, 0, 0, 1)',
                chat_display: 0,
                avatar_style: 3,
                font_scale: 1.08,
            },
        });
        invalidateLegacyThemeMigration(harness.handle);
        await ensureLegacyThemesMigrated(harness.handle);

        const afterBuiltinMigrate = await getSettingsRepo().get(harness.handle);
        expect(afterBuiltinMigrate.power_user.theme).toBe('Lens');
        expect(afterBuiltinMigrate.power_user.font_scale).toBe(1.08);
        expect(afterBuiltinMigrate.power_user.theme_overrides).toEqual({
            Lens: {
                chat_display: 0,
            },
        });
        expect(Object.prototype.hasOwnProperty.call(afterBuiltinMigrate.power_user, 'main_text_color')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(afterBuiltinMigrate.power_user, 'chat_display')).toBe(false);
        expect(Object.prototype.hasOwnProperty.call(afterBuiltinMigrate.power_user, 'avatar_style')).toBe(false);
    });

    test('invalidation arriving while migration is in flight prevents stale memoization and re-runs migration', async () => {
        await getSettingsRepo().save(harness.handle, { power_user: { theme: 'Lens' } });
        const settingsRepo = getSettingsRepo();
        const origRead = settingsRepo.read.bind(settingsRepo);
        let releaseFirstRead;
        let firstReadStarted;
        const firstReadReady = new Promise((resolve) => { firstReadStarted = resolve; });
        const firstReadGate = new Promise((resolve) => { releaseFirstRead = resolve; });
        let intercepted = false;

        const readSpy = jest.spyOn(settingsRepo, 'read').mockImplementation(async (...args) => {
            const result = await origRead(...args);
            if (!intercepted && args[0] === harness.handle) {
                intercepted = true;
                firstReadStarted();
                await firstReadGate;
            }
            return result;
        });

        try {
            const firstMigration = ensureLegacyThemesMigrated(harness.handle);
            await firstReadReady;

            // Simulate sync writing legacy settings and invalidating while firstMigration is still running
            await settingsRepo.save(harness.handle, {
                power_user: {
                    theme: 'Dark Lite',
                    custom_css: '#chat { border: 2px solid violet; }',
                },
            });
            invalidateLegacyThemeMigration(harness.handle);

            // A concurrent request arriving after invalidation must observe migrated state, not stale completion
            const secondMigration = ensureLegacyThemesMigrated(harness.handle);
            releaseFirstRead();
            await Promise.all([firstMigration, secondMigration]);

            const after = await settingsRepo.get(harness.handle);
            expect(after.power_user.theme).toBe('Dark Lite (Custom)');
            expect(Object.prototype.hasOwnProperty.call(after.power_user, 'custom_css')).toBe(false);
        } finally {
            readSpy.mockRestore();
        }
    });

    test('sync afterReconcile hook invalidates memoized legacy migration cache when settings.json or themes/* changes', async () => {
        await getSettingsRepo().save(harness.handle, { power_user: { theme: 'Lens' } });
        await ensureLegacyThemesMigrated(harness.handle);

        // Simulate a synced legacy settings.json arriving after initial migration memoization
        await getSettingsRepo().save(harness.handle, {
            power_user: {
                theme: 'Dark Lite',
                custom_css: '#chat { opacity: 0.9; }',
            },
        });

        const syncOwner = {
            handle: harness.handle,
            userRoot: harness.dirs.root,
            directories: harness.dirs,
        };

        // Unrelated sync files must NOT invalidate the migration cache
        await runAfterReconcile(syncOwner, { written: ['stats.json'], deleted: [] });
        await ensureLegacyThemesMigrated(harness.handle);
        expect((await getSettingsRepo().get(harness.handle)).power_user.custom_css).toBe('#chat { opacity: 0.9; }');

        // Sync touching settings.json invalidates cache and triggers migration cleanly
        await runAfterReconcile(syncOwner, { written: ['settings.json'], deleted: [] });
        await ensureLegacyThemesMigrated(harness.handle);
        const migratedSettings = await getSettingsRepo().get(harness.handle);
        expect(migratedSettings.power_user.theme).toBe('Dark Lite (Custom)');
        expect(Object.prototype.hasOwnProperty.call(migratedSettings.power_user, 'custom_css')).toBe(false);

        // Sync touching themes/* also invalidates cache so unmodified legacy seeds are cleaned up
        const builtinLens = getBuiltinTheme('Lens');
        const unmodifiedSeed = { ...builtinLens, custom_css: LENS_CSS };
        delete unmodifiedSeed.builtin;
        delete unmodifiedSeed.builtin_stylesheet;
        await getNamedDocRepo().save(harness.handle, 'themes', 'Lens', unmodifiedSeed);

        await runAfterReconcile(syncOwner, { written: ['themes/Lens.json'], deleted: [] });
        await ensureLegacyThemesMigrated(harness.handle);
        expect(await getNamedDocRepo().get(harness.handle, 'themes', 'Lens')).toBeNull();
    });
});

describe('Client theme-manager proxy, lazy loading, stylesheet order, and independent derivation', () => {
    test('lazy-loads unselected themes on demand, proxies custom_css/palettes without auto disk overwrite, and allows session-only overlay on built-in themes', async () => {
        const fakeDoc = createFakeDocument();
        const readTheme = jest.fn(async (name) => {
            if (name === 'ExternalA') {
                return { name: 'ExternalA', custom_css: 'body { color: blue; }' };
            }
            if (name === 'Lens') {
                return { name: 'Lens', builtin: true, builtin_stylesheet: 'css/themes/lens.css', custom_css: '' };
            }
            return null;
        });
        const onCustomCssApplied = jest.fn();
        const onThemeDraftChanged = jest.fn();
        const onBuiltinWriteBlocked = jest.fn();

        const manager = createThemeManager({
            readTheme,
            invalidateReads: jest.fn(),
            onCustomCssApplied,
            onThemeDraftChanged,
            onBuiltinWriteBlocked,
            getDocument: () => fakeDoc,
        });

        const powerUser = { theme: 'Lens', chat_width: 55 };
        manager.installPowerUserProxies(powerUser);

        // Hydrate from bootstrap summary payload: only active Lens doc is present
        manager.hydrateFromSettingsData({
            theme_directory: { names: ['ExternalA', 'Lens'], builtin: ['Lens'], user: ['ExternalA'] },
            active_theme: { name: 'Lens', source: 'builtin', builtin: true, builtin_stylesheet: 'css/themes/lens.css', custom_css: '' },
            themes: [
                { name: 'ExternalA', source: 'user', builtin: false, _summary: true },
                { name: 'Lens', source: 'builtin', builtin: true, builtin_stylesheet: 'css/themes/lens.css', custom_css: '' },
            ],
        });
        manager.setActiveTheme(manager.getCachedTheme('Lens'));

        // Unselected theme was NOT eagerly fetched
        expect(readTheme).not.toHaveBeenCalled();
        expect(manager.getCachedTheme('ExternalA')).toBeNull();

        // Non-enumerable proxy: custom_css and palettes are NEVER serialized to settings.json
        expect(JSON.parse(JSON.stringify(powerUser))).toEqual({ theme: 'Lens', chat_width: 55 });
        expect(powerUser.custom_css).toBe('');

        // Built-in stylesheet mounts BEFORE custom-style without version query strings
        manager.applyCustomStyleTag('');
        const mountPromise = manager.mountBuiltinStylesheet('css/themes/lens.css');
        const link = fakeDoc.getElementById('builtin-theme-style');
        const customStyle = fakeDoc.getElementById('custom-style');
        expect(link).not.toBeNull();
        expect(link.getAttribute('href')).toBe('css/themes/lens.css');
        expect(fakeDoc.head.children.indexOf(link)).toBeLessThan(fakeDoc.head.children.indexOf(customStyle));
        link.dispatchEvent('load');
        await mountPromise;

        // Extensions writing power_user.custom_css on a built-in theme apply a session-only
        // overlay to #custom-style without mutating the cached built-in document
        powerUser.custom_css = 'body { background: red; }';
        expect(powerUser.custom_css).toBe('body { background: red; }');
        expect(customStyle.textContent).toBe('body { background: red; }');
        expect(manager.getCachedTheme('Lens', 'builtin').custom_css).toBe('');
        expect(onCustomCssApplied).toHaveBeenLastCalledWith('body { background: red; }', { builtinSessionOverlay: true });

        // Writing palettes on a built-in theme remains blocked
        powerUser.palettes = {
            default: 'custom',
            items: [
                { id: 'custom', label: 'Custom', title: 'Custom' },
                { id: 'alt', label: 'Alt', title: 'Alt' },
            ],
        };
        expect(onBuiltinWriteBlocked).toHaveBeenCalledWith('palettes', 'Lens');

        // Switching to unselected ExternalA lazy-fetches it once and clears session overlay
        const extDoc = await manager.ensureThemeLoaded('ExternalA');
        expect(readTheme).toHaveBeenCalledTimes(1);
        expect(readTheme).toHaveBeenCalledWith('ExternalA');
        manager.setActiveTheme(extDoc);
        await manager.mountBuiltinStylesheet('');
        expect(fakeDoc.getElementById('builtin-theme-style')).toBeNull();
        expect(powerUser.custom_css).toBe('body { color: blue; }');

        // Writing power_user.custom_css on a user theme updates session draft only (never mutates disk cache automatically)
        powerUser.custom_css = 'body { color: green; }';
        expect(powerUser.custom_css).toBe('body { color: green; }');
        expect(manager.hasUnsavedThemeDraft()).toBe(true);
        expect(manager.getCachedTheme('ExternalA', 'user').custom_css).toBe('body { color: blue; }');
        expect(onCustomCssApplied).toHaveBeenLastCalledWith('body { color: green; }', { builtinSessionOverlay: false });
        expect(onThemeDraftChanged).toHaveBeenLastCalledWith(expect.objectContaining({
            name: 'ExternalA',
            source: 'user',
            themeKey: 'ExternalA',
            baseCss: 'body { color: blue; }',
            draftCss: 'body { color: green; }',
            draftScalars: {},
            cssDirty: true,
            scalarsDirty: false,
            isDirty: true,
        }));
        expect(JSON.parse(JSON.stringify(powerUser))).toEqual({ theme: 'Lens', chat_width: 55 });
        expect(manager.getCachedTheme('ExternalA', 'user').custom_css).toBe('body { color: blue; }');
    });

    test('mountBuiltinStylesheet rejects on link error and discardThemeDraft restores disk master CSS and scalars', async () => {
        const fakeDoc = createFakeDocument();
        const onStylesheetLoaded = jest.fn();
        const onCustomCssApplied = jest.fn();
        const manager = createThemeManager({
            invalidateReads: jest.fn(),
            onStylesheetLoaded,
            onCustomCssApplied,
            getDocument: () => fakeDoc,
        });

        const mountPromise = manager.mountBuiltinStylesheet('css/themes/broken.css');
        const link = fakeDoc.getElementById('builtin-theme-style');
        expect(link).not.toBeNull();
        link.dispatchEvent('error');
        await expect(mountPromise).rejects.toThrow('Failed to load built-in theme stylesheet');
        expect(fakeDoc.getElementById('builtin-theme-style')).toBeNull();
        expect(onStylesheetLoaded).not.toHaveBeenCalled();

        const powerUser = { theme: 'Editable' };
        manager.installPowerUserProxies(powerUser);
        manager.setActiveTheme({ name: 'Editable', blur_strength: 6, custom_css: 'body { color: white; }' });
        powerUser.custom_css = 'body { color: red; }';
        powerUser.blur_strength = 18;
        expect(powerUser.custom_css).toBe('body { color: red; }');
        expect(powerUser.blur_strength).toBe(18);
        expect(manager.hasUnsavedThemeDraft()).toBe(true);
        expect(manager.getCachedTheme('Editable').custom_css).toBe('body { color: white; }');

        const restored = manager.discardThemeDraft();
        expect(restored.css).toBe('body { color: white; }');
        expect(restored.scalars.blur_strength).toBe(6);
        expect(powerUser.custom_css).toBe('body { color: white; }');
        expect(powerUser.blur_strength).toBe(6);
        expect(manager.hasUnsavedThemeDraft()).toBe(false);
        expect(onCustomCssApplied).toHaveBeenLastCalledWith('body { color: white; }', { builtinSessionOverlay: false, resetHistory: true });
    });

    test('deriving produces completely independent copies for both built-in and non-built-in themes', async () => {
        const fetchStylesheet = jest.fn(async (href) => `/* live ${href} */\nbody { color: cyan; }`);
        const manager = createThemeManager({
            fetchStylesheet,
            invalidateReads: jest.fn(),
        });

        const builtinLens = {
            name: 'Lens',
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
            custom_css: '',
            palettes: {
                default: 'night',
                items: [
                    { id: 'night', label: 'Night', title: 'Night' },
                    { id: 'mist', label: 'Mist', title: 'Mist' },
                ],
            },
        };

        const derivedFromBuiltin = await manager.buildIndependentThemeSnapshot({
            name: 'Lens (Custom)',
            baseFields: { chat_width: 60 },
            sourceTheme: builtinLens,
        });
        expect(fetchStylesheet).toHaveBeenCalledWith('css/themes/lens.css');
        expect(derivedFromBuiltin.builtin).toBeUndefined();
        expect(derivedFromBuiltin.builtin_stylesheet).toBeUndefined();
        expect(derivedFromBuiltin.custom_css).toBe('/* live css/themes/lens.css */\nbody { color: cyan; }');
        expect(derivedFromBuiltin.palettes.items).toHaveLength(2);

        // Mutating the derived copy's palettes does NOT mutate the source theme
        derivedFromBuiltin.palettes.items[0].label = 'Mutated';
        expect(builtinLens.palettes.items[0].label).toBe('Night');

        // Deriving from a non-built-in theme also produces an independent copy
        const externalTheme = {
            name: 'MyExternal',
            custom_css: 'body { margin: 4px; }',
            palettes: {
                default: 'warm',
                items: [
                    { id: 'warm', label: 'Warm', title: 'Warm' },
                    { id: 'cool', label: 'Cool', title: 'Cool' },
                ],
            },
        };
        const derivedFromExternal = await manager.buildIndependentThemeSnapshot({
            name: 'MyExternal (Copy)',
            baseFields: { chat_width: 55 },
            sourceTheme: externalTheme,
        });
        expect(derivedFromExternal.custom_css).toBe('body { margin: 4px; }');
        derivedFromExternal.custom_css = 'body { margin: 12px; }';
        derivedFromExternal.palettes.items[0].label = 'Changed';
        expect(externalTheme.custom_css).toBe('body { margin: 4px; }');
        expect(externalTheme.palettes.items[0].label).toBe('Warm');
    });

    test('keeps #builtin-theme-style -> #custom-style -> #theme-overrides-style tail anchor order in <head>', async () => {
        const fakeDoc = createFakeDocument();
        const overridesLink = fakeDoc.createElement('link');
        overridesLink.setAttribute('id', 'theme-overrides-style');
        overridesLink.setAttribute('rel', 'stylesheet');
        overridesLink.setAttribute('href', 'css/theme-overrides.css');
        fakeDoc.head.appendChild(overridesLink);

        const manager = createThemeManager({
            invalidateReads: jest.fn(),
            getDocument: () => fakeDoc,
        });

        const mount1 = manager.mountBuiltinStylesheet('css/themes/lens.css');
        const builtinEl = fakeDoc.getElementById('builtin-theme-style');
        builtinEl.dispatchEvent('load');
        await mount1;
        manager.applyCustomStyleTag('body { color: white; }');

        const customEl = fakeDoc.getElementById('custom-style');
        const idxOf = (el) => fakeDoc.head.children.indexOf(el);
        expect(idxOf(builtinEl)).toBeLessThan(idxOf(customEl));
        expect(idxOf(customEl)).toBeLessThan(idxOf(overridesLink));

        // Even if #custom-style is appended after #theme-overrides-style, mounting/applying restores tail order
        fakeDoc.head.appendChild(customEl);
        expect(idxOf(customEl)).toBeGreaterThan(idxOf(overridesLink));
        await manager.mountBuiltinStylesheet('css/themes/lens.css');
        expect(idxOf(builtinEl)).toBeLessThan(idxOf(customEl));
        expect(idxOf(customEl)).toBeLessThan(idxOf(overridesLink));
    });

    test('enforces three-tier orthogonal boundaries across default seeds, 13 skin scalar drafts, per-theme layout overrides, and 22 global preferences', async () => {
        // 1. Verify default/content/settings.json and all 6 built-in themes obey three-tier ownership
        const defaultSettings = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'default/content/settings.json'), 'utf8'));
        expect(defaultSettings.power_user.font_scale).toBe(1);
        expect(defaultSettings.power_user.reduced_motion).toBe(false);
        for (const key of [...THEME_SKIN_SCALAR_KEYS, ...THEME_LAYOUT_DEFAULT_KEYS, 'custom_css', 'palettes']) {
            expect(Object.prototype.hasOwnProperty.call(defaultSettings.power_user, key)).toBe(false);
        }

        expect(RETIRED_THEME_PREFERENCE_KEYS).toHaveLength(22);
        expect(THEME_SKIN_SCALAR_KEYS).toHaveLength(13);
        expect(THEME_LAYOUT_DEFAULT_KEYS).toEqual(['chat_display', 'avatar_style']);
        expect(THEME_POWER_USER_KEYS).toHaveLength(15);

        for (const builtin of listBuiltinThemes()) {
            for (const retiredKey of RETIRED_THEME_PREFERENCE_KEYS) {
                expect(Object.prototype.hasOwnProperty.call(builtin, retiredKey)).toBe(false);
            }
        }
        expect(getBuiltinTheme('Dark Lite').blur_strength).toBe(0);

        // 2. Verify power_user non-enumerable proxies, unified draft lifecycle, per-theme layout overrides, and 22 global preferences stability
        const overridesStore = {};
        const onBuiltinWriteBlocked = jest.fn();
        const onThemeDraftChanged = jest.fn();
        const onLayoutOverrideChanged = jest.fn((themeKey, patch) => {
            const next = { ...(overridesStore[themeKey] || {}) };
            for (const [k, v] of Object.entries(patch)) {
                if (v === null || v === undefined) delete next[k];
                else next[k] = v;
            }
            if (Object.keys(next).length > 0) overridesStore[themeKey] = next;
            else delete overridesStore[themeKey];
        });

        const manager = createThemeManager({
            invalidateReads: jest.fn(),
            fetchStylesheet: async () => '/* lens sheet */',
            onBuiltinWriteBlocked,
            onThemeDraftChanged,
            getThemeOverride: (themeKey) => overridesStore[themeKey] || null,
            onLayoutOverrideChanged,
        });

        const globalPrefValues = {
            font_scale: 1.22,
            chat_width: 68,
            reduced_motion: true,
            hideChatAvatars_enabled: true,
            media_display: 'gallery',
            fast_ui_mode: true,
            waifuMode: true,
            zoomed_avatar_magnification: false,
            compact_input_area: false,
            click_to_edit: true,
            timestamps_enabled: false,
            timer_enabled: false,
            mesIDDisplay_enabled: false,
            message_token_count_enabled: false,
            timestamp_model_icon: true,
            show_swipe_num_all_messages: false,
            expand_message_actions: true,
            toastr_position: 'toast-bottom-right',
            hotswap_enabled: false,
            bogus_folders: false,
            enableZenSliders: true,
            enableLabMode: false,
        };
        const powerUser = {
            theme: 'Lens',
            theme_overrides: overridesStore,
            ...globalPrefValues,
        };
        manager.installPowerUserProxies(powerUser);

        // Built-in Lens active: skin scalars are read-only, layout overrides save sparsely per theme, 22 global prefs never change
        const builtinLens = getBuiltinTheme('Lens');
        manager.setActiveTheme(builtinLens);
        expect(powerUser.blur_strength).toBe(8);
        expect(powerUser.chat_display).toBe(1);
        expect(powerUser.avatar_style).toBe(3);

        powerUser.blur_strength = 20;
        powerUser.main_text_color = 'rgba(255, 0, 0, 1)';
        expect(powerUser.blur_strength).toBe(8);
        expect(powerUser.main_text_color).toBe(builtinLens.main_text_color);
        expect(onBuiltinWriteBlocked).toHaveBeenCalledWith('blur_strength', 'Lens');
        expect(onBuiltinWriteBlocked).toHaveBeenCalledWith('main_text_color', 'Lens');

        // Overriding chat_display on built-in Lens writes theme_overrides.Lens.chat_display; setting back to default deletes it
        powerUser.chat_display = 0;
        powerUser.avatar_style = 2;
        expect(powerUser.chat_display).toBe(0);
        expect(powerUser.avatar_style).toBe(2);
        expect(overridesStore.Lens).toEqual({ chat_display: 0, avatar_style: 2 });

        powerUser.avatar_style = 3; // matches Lens baseline default
        expect(overridesStore.Lens).toEqual({ chat_display: 0 });

        // Switch to a user custom theme: Lens layout override stays isolated, user theme edits enter session draft without touching settings.json
        const userTheme = {
            name: 'EditableVelvet',
            source: 'user',
            builtin: false,
            main_text_color: 'rgba(230, 230, 240, 1)',
            blur_strength: 5,
            shadow_width: 1,
            noShadows: false,
            chat_display: 2,
            avatar_style: 0,
            custom_css: 'body { color: #e6e6f0; }',
        };
        manager.setActiveTheme(userTheme);
        powerUser.theme = 'EditableVelvet';
        expect(powerUser.chat_display).toBe(2);
        expect(powerUser.avatar_style).toBe(0);
        expect(manager.hasUnsavedThemeDraft()).toBe(false);

        powerUser.blur_strength = 12;
        powerUser.noShadows = true;
        expect(powerUser.blur_strength).toBe(12);
        expect(powerUser.noShadows).toBe(true);
        expect(manager.hasUnsavedScalarDraft()).toBe(true);
        expect(manager.hasUnsavedCustomCssDraft()).toBe(false);
        expect(manager.hasUnsavedThemeDraft()).toBe(true);
        expect(onThemeDraftChanged).toHaveBeenLastCalledWith(expect.objectContaining({
            name: 'EditableVelvet',
            themeKey: 'EditableVelvet',
            scalarsDirty: true,
            cssDirty: false,
            isDirty: true,
            draftScalars: { blur_strength: 12, noShadows: true },
        }));

        // Serializing powerUser for settings.json NEVER includes any Tier 1 scalar, layout accessor, custom_css, or palettes,
        // and ALL 22 Tier 3 global preferences remain 100% intact across theme switches!
        const serializedPowerUser = JSON.parse(JSON.stringify(powerUser));
        for (const key of [...THEME_SKIN_SCALAR_KEYS, ...THEME_LAYOUT_DEFAULT_KEYS, 'custom_css', 'palettes']) {
            expect(Object.prototype.hasOwnProperty.call(serializedPowerUser, key)).toBe(false);
        }
        expect(serializedPowerUser).toMatchObject(globalPrefValues);

        // Discarding unified draft restores both scalars and CSS to saved disk master
        powerUser.custom_css = 'body { color: hotpink; }';
        expect(manager.hasUnsavedCustomCssDraft()).toBe(true);
        manager.discardThemeDraft();
        expect(manager.hasUnsavedThemeDraft()).toBe(false);
        expect(powerUser.blur_strength).toBe(5);
        expect(powerUser.noShadows).toBe(false);
        expect(powerUser.custom_css).toBe('body { color: #e6e6f0; }');

        // Switch back to built-in Lens: per-theme chat_display override (0) is still remembered, global prefs unchanged
        manager.setActiveTheme(builtinLens);
        powerUser.theme = 'Lens';
        expect(powerUser.chat_display).toBe(0);
        expect(powerUser.avatar_style).toBe(3);
        for (const [k, v] of Object.entries(globalPrefValues)) {
            expect(powerUser[k]).toBe(v);
        }

        // Deriving/snapshotting bakes effective chat_display/avatar_style and strips any retired Tier 3 fields
        const derived = await manager.buildIndependentThemeSnapshot({
            name: 'Lens (Baked)',
            baseFields: {
                chat_display: powerUser.chat_display,
                avatar_style: powerUser.avatar_style,
                font_scale: 1.5,
                chat_width: 90,
            },
            sourceTheme: builtinLens,
        });
        expect(derived.chat_display).toBe(0);
        expect(derived.avatar_style).toBe(3);
        expect(derived.font_scale).toBeUndefined();
        expect(derived.chat_width).toBeUndefined();
        expect(derived.custom_css).toBe('/* lens sheet */');
    });
});
