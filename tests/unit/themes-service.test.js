import fs from 'node:fs';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';
import { getNamedDocRepo, getSettingsRepo, getStorageEngine, setReadOnly } from '../../src/storage/index.js';
import { applyJsonPatch } from '../../src/storage/repositories/json-patch.js';
import { isCompositeWorldMutationActive } from '../../src/storage/world-reference-coordination.js';
import { acquireWriter, getGateState, setDirtyListener } from '../../src/sync/in-progress-gate.js';
import { resolveUserTrashRoot, restoreTrashEntry } from '../../src/trash/service.js';
import { getBuiltinTheme, listBuiltinThemeNames } from '../../src/themes/builtin-themes.js';
import { ensureLegacyThemesMigrated, invalidateLegacyThemeMigration } from '../../src/themes/theme-migration.js';
import * as themesEndpoint from '../../src/endpoints/themes.js';
import {
    ThemeConflictError,
    ThemeDomainError,
    ThemeNotFoundError,
    ThemeReadOnlyError,
    ThemeValidationError,
} from '../../src/themes/errors.js';
import {
    deleteTheme,
    deleteThemesBatch,
    getTheme,
    getThemeDirectory,
    listThemes,
    loadThemesForSettings,
    patchTheme,
    renameTheme,
    saveTheme,
} from '../../src/themes/service.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(predicate) {
    while (!predicate()) {
        await tick();
    }
}

function ownerOf(harness) {
    return {
        handle: harness.handle,
        directories: harness.dirs,
    };
}

describe('themes domain service', () => {
    afterEach(() => {
        setReadOnly(false);
        setDirtyListener(null);
        jest.restoreAllMocks();
    });

    test('exports typed error hierarchy and legacy endpoint helper', () => {
        expect(new ThemeValidationError('bad')).toBeInstanceOf(ThemeDomainError);
        expect(new ThemeNotFoundError('missing')).toBeInstanceOf(ThemeDomainError);
        expect(new ThemeReadOnlyError('readonly')).toBeInstanceOf(ThemeDomainError);
        expect(typeof themesEndpoint.getThemeDirectory).toBe('function');
    });

    testWithResources('enforces built-in read-only protection and strips internal fields uniformly', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const builtinName = listBuiltinThemeNames()[0];

        await expect(saveTheme(owner, { name: builtinName, main_text_color: '#fff' }))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);
        await expect(saveTheme(owner, { name: 'CustomOne', source: 'builtin', main_text_color: '#fff' }))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);
        await expect(patchTheme(owner, builtinName, { main_text_color: '#fff' }))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);
        await expect(deleteTheme(owner, builtinName))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);
        await expect(deleteThemesBatch(owner, { names: [builtinName] }))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);
        await expect(deleteThemesBatch(owner, { names: ['CustomOne'], source: 'builtin' }))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);

        await saveTheme(owner, {
            name: 'CleanUserTheme',
            main_text_color: '#123456',
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
            source: 'user',
            _summary: true,
        });

        const stored = await getNamedDocRepo().get(h.handle, 'themes', 'CleanUserTheme');
        expect(stored).toEqual({
            name: 'CleanUserTheme',
            main_text_color: '#123456',
        });

        // Simulate dirty internal fields persisted directly into repo.
        await getNamedDocRepo().save(h.handle, 'themes', 'DirtyUserTheme', {
            name: 'DirtyUserTheme',
            blur_strength: 5,
            builtin: true,
            builtin_stylesheet: 'css/themes/lens.css',
            source: 'builtin',
            _summary: true,
        });

        const readDirty = await getTheme(owner, 'DirtyUserTheme');
        expect(readDirty).toEqual({ name: 'DirtyUserTheme', blur_strength: 5 });

        const patched = await patchTheme(owner, 'DirtyUserTheme', {
            name: 'IgnoredRename',
            blur_strength: null,
            font_scale: 1.1,
            builtin: true,
            source: 'builtin',
        });
        expect(patched.ok).toBe(true);
        expect(patched.theme).toEqual({
            name: 'DirtyUserTheme',
            font_scale: 1.1,
        });
    });

    testWithResources('resolves getThemeDirectory and loadThemesForSettings precedence consistently', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const builtinNames = listBuiltinThemeNames();

        await saveTheme(owner, { name: 'AlphaUser', custom_css: 'body{color:red}' });
        // Shadow built-in Lens with a user theme directly in repo.
        await getNamedDocRepo().save(h.handle, 'themes', 'Lens', {
            name: 'Lens',
            custom_css: 'body{letter-spacing:1px}',
        });

        const dir = await getThemeDirectory(owner);
        expect(dir.builtin).toEqual(builtinNames);
        expect(dir.user).toEqual(['AlphaUser', 'Lens']);
        expect(await listThemes(owner)).toEqual(dir);
        expect(await themesEndpoint.getThemeDirectory(h.handle)).toEqual(dir);

        const full = await loadThemesForSettings(owner, { includeContents: true });
        expect(full.theme_directory).toEqual(dir);
        const alphaEntry = full.themes.find((t) => t.name === 'AlphaUser');
        expect(alphaEntry).toEqual({ name: 'AlphaUser', custom_css: 'body{color:red}' });
        const lensEntries = full.themes.filter((t) => t.name === 'Lens');
        expect(lensEntries).toHaveLength(2);
        expect(lensEntries[0]).toMatchObject({ name: 'Lens', source: 'user', builtin: false });
        expect(lensEntries[1]).toMatchObject({ name: 'Lens', source: 'builtin', builtin: true });

        const summaryPreferUser = await loadThemesForSettings(owner, {
            includeContents: false,
            selectedThemeName: 'Lens',
            selectedThemeSource: 'user',
        });
        expect(summaryPreferUser.themes.find((t) => t.name === 'Lens' && t.source === 'user').custom_css)
            .toBe('body{letter-spacing:1px}');
        expect(summaryPreferUser.themes.find((t) => t.name === 'Lens' && t.source === 'builtin')._summary)
            .toBe(true);

        const summaryPreferBuiltin = await loadThemesForSettings(owner, {
            includeContents: false,
            selectedThemeName: 'Lens',
            selectedThemeSource: 'builtin',
        });
        expect(summaryPreferBuiltin.themes.find((t) => t.name === 'Lens' && t.source === 'builtin')._summary)
            .toBeUndefined();
        expect(summaryPreferBuiltin.themes.find((t) => t.name === 'Lens' && t.source === 'user')._summary)
            .toBe(true);
    });

    testWithResources('deleteThemesBatch cleans theme_overrides, stages trash, and rolls back on fault', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const repo = getNamedDocRepo();
        const settingsRepo = getSettingsRepo();

        await saveTheme(owner, { name: 'ThemeA', main_text_color: '#111' });
        await saveTheme(owner, { name: 'ThemeB', main_text_color: '#222' });
        await settingsRepo.save(h.handle, {
            power_user: {
                theme_overrides: {
                    ThemeA: { font_scale: 1.2 },
                    KeepTheme: { font_scale: 1.0 },
                },
            },
        });

        const origPatch = settingsRepo.patch.bind(settingsRepo);
        let failPatch = true;
        const patchSpy = jest.spyOn(settingsRepo, 'patch').mockImplementation(async (...args) => {
            if (failPatch) {
                throw new Error('simulated settings patch fault');
            }
            return origPatch(...args);
        });

        await expect(deleteThemesBatch(owner, { names: ['ThemeA', 'ThemeB'] }))
            .rejects.toThrow('simulated settings patch fault');

        expect((await repo.get(h.handle, 'themes', 'ThemeA')).main_text_color).toBe('#111');
        expect((await repo.get(h.handle, 'themes', 'ThemeB')).main_text_color).toBe('#222');
        expect((await settingsRepo.get(h.handle)).power_user.theme_overrides).toEqual({
            ThemeA: { font_scale: 1.2 },
            KeepTheme: { font_scale: 1.0 },
        });
        const trashRoot = resolveUserTrashRoot(owner);
        const trashEntries = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : [];
        expect(trashEntries).toEqual([]);

        failPatch = false;
        patchSpy.mockRestore();

        const result = await deleteThemesBatch(owner, { names: ['ThemeA', 'ThemeB'] });
        expect(result.ok).toBe(true);
        expect(result.deleted).toEqual(['ThemeA', 'ThemeB']);
        expect(typeof result.undoToken).toBe('string');
        expect(await repo.get(h.handle, 'themes', 'ThemeA')).toBeNull();
        expect(await repo.get(h.handle, 'themes', 'ThemeB')).toBeNull();
        expect((await settingsRepo.get(h.handle)).power_user.theme_overrides).toEqual({
            KeepTheme: { font_scale: 1.0 },
        });
    });

    testWithResources('ensureLegacyThemesMigrated wraps mutating migrations in runGatedWrite and skips lock when clean', async (scope) => {
        const dirtyProbe = jest.fn();
        setDirtyListener(dirtyProbe);
        const h = await makeEndpointHarness({ scope, mode: 'fs', mount: () => {} });
        const settingsRepo = getSettingsRepo();

        // Clean user: even with invalidated cache, must NOT wait on writer lock or emit dirty.
        await settingsRepo.save(h.handle, { power_user: { theme: 'Lens' } });
        invalidateLegacyThemeMigration(h.handle);

        const releaseClean = await acquireWriter(h.dirs.root);
        let cleanDone = false;
        const cleanRun = ensureLegacyThemesMigrated(h.handle, h.dirs.root).then(() => { cleanDone = true; });
        await tick();
        expect(cleanDone).toBe(true);
        expect(getGateState(h.dirs.root).waitingReaders).toBe(0);
        expect(dirtyProbe).not.toHaveBeenCalled();
        releaseClean();
        await cleanRun;

        // Legacy user with custom_css must acquire runGatedWrite and notify dirty.
        const builtinDarkLite = getBuiltinTheme('Dark Lite');
        const legacySeed = { ...builtinDarkLite };
        delete legacySeed.builtin;
        await getNamedDocRepo().save(h.handle, 'themes', 'Dark Lite', legacySeed);
        await settingsRepo.save(h.handle, {
            power_user: {
                theme: 'Dark Lite',
                custom_css: '#chat { border: 1px solid gold; }',
            },
        });
        invalidateLegacyThemeMigration(h.handle);

        const releaseWriter = await acquireWriter(h.dirs.root);
        let migrationDone = false;
        const migrationRun = ensureLegacyThemesMigrated(h.handle, h.dirs.root).then(() => { migrationDone = true; });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(migrationDone).toBe(false);
        releaseWriter();
        await migrationRun;

        expect(dirtyProbe).toHaveBeenCalledTimes(1);
        expect(dirtyProbe).toHaveBeenCalledWith({ handle: h.handle, userRoot: h.dirs.root });
        expect(await getNamedDocRepo().get(h.handle, 'themes', 'Dark Lite')).toBeNull();
        expect((await settingsRepo.get(h.handle)).power_user.theme).toBe('Dark Lite (Custom)');

        // Calling again after migration completes must skip lock and dirty notification.
        dirtyProbe.mockClear();
        invalidateLegacyThemeMigration(h.handle);
        const releaseAfter = await acquireWriter(h.dirs.root);
        let afterDone = false;
        const afterRun = ensureLegacyThemesMigrated(h.handle, h.dirs.root).then(() => { afterDone = true; });
        await tick();
        expect(afterDone).toBe(true);
        expect(getGateState(h.dirs.root).waitingReaders).toBe(0);
        expect(dirtyProbe).not.toHaveBeenCalled();
        releaseAfter();
        await afterRun;
    });

    testWithResources('patchTheme, deleteThemesBatch, saveTheme, and deleteTheme read inside syncGate', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'fs', mount: () => {} });
        const owner = ownerOf(h);
        const repo = getNamedDocRepo();
        const builtinName = listBuiltinThemeNames()[0];

        await saveTheme(owner, { name: 'ThemeRace', main_text_color: '#111111' });

        // 1. patchTheme must observe post-writer state instead of overwriting with stale merge.
        const releasePatchWriter = await acquireWriter(h.dirs.root);
        let patchSettled = false;
        const pendingPatch = patchTheme(owner, 'ThemeRace', { font_scale: 1.25 }).then((res) => {
            patchSettled = true;
            return res;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(patchSettled).toBe(false);
        await repo.save(h.handle, 'themes', 'ThemeRace', {
            name: 'ThemeRace',
            main_text_color: '#abcdef',
            sync_field: 'from-sync',
        });
        releasePatchWriter();

        const patchResult = await pendingPatch;
        expect(patchResult.theme).toEqual({
            name: 'ThemeRace',
            main_text_color: '#abcdef',
            sync_field: 'from-sync',
            font_scale: 1.25,
        });
        expect(await repo.get(h.handle, 'themes', 'ThemeRace')).toEqual(patchResult.theme);

        // 2. deleteThemesBatch must snapshot post-writer state into trash.
        const releaseBatchWriter = await acquireWriter(h.dirs.root);
        let batchSettled = false;
        const pendingBatch = deleteThemesBatch(owner, { names: ['ThemeRace'] }).then((res) => {
            batchSettled = true;
            return res;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(batchSettled).toBe(false);
        await repo.save(h.handle, 'themes', 'ThemeRace', {
            name: 'ThemeRace',
            main_text_color: '#999999',
            sync_field: 'post-writer-snapshot',
        });
        releaseBatchWriter();

        const batchResult = await pendingBatch;
        expect(batchResult.deleted).toEqual(['ThemeRace']);
        expect(await repo.get(h.handle, 'themes', 'ThemeRace')).toBeNull();
        await restoreTrashEntry(owner, batchResult.undoToken);
        expect(await repo.get(h.handle, 'themes', 'ThemeRace')).toEqual({
            name: 'ThemeRace',
            main_text_color: '#999999',
            sync_field: 'post-writer-snapshot',
        });

        // 3. saveTheme must check built-in shadow existence after waiting for sync writer.
        const releaseSaveWriter = await acquireWriter(h.dirs.root);
        let saveSettled = false;
        const pendingSave = saveTheme(owner, {
            name: builtinName,
            main_text_color: '#222222',
        }).then((res) => {
            saveSettled = true;
            return res;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(saveSettled).toBe(false);
        await repo.save(h.handle, 'themes', builtinName, {
            name: builtinName,
            main_text_color: '#000000',
        });
        releaseSaveWriter();

        const savedShadow = await pendingSave;
        expect(savedShadow.ok).toBe(true);
        expect((await repo.get(h.handle, 'themes', builtinName)).main_text_color).toBe('#222222');

        // 4. deleteTheme must check built-in shadow existence after waiting for sync writer.
        const releaseDeleteWriter = await acquireWriter(h.dirs.root);
        let deleteSettled = false;
        const pendingDelete = deleteTheme(owner, builtinName).finally(() => {
            deleteSettled = true;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(deleteSettled).toBe(false);
        await repo.delete(h.handle, 'themes', builtinName);
        releaseDeleteWriter();

        await expect(pendingDelete).rejects.toBeInstanceOf(ThemeReadOnlyError);
    });

    testWithResources('serializes concurrent theme writes via withCompositeWorldMutation and supports atomic renameTheme + POST /api/themes/rename', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => {
                app.use('/api/themes', themesEndpoint.router);
                app.use(storageErrorHandler);
            },
        });
        const owner = ownerOf(h);
        const engine = getStorageEngine();
        const repo = getNamedDocRepo();
        const settingsRepo = getSettingsRepo();
        const builtinName = listBuiltinThemeNames()[0];

        expect(new ThemeConflictError('exists')).toBeInstanceOf(ThemeDomainError);
        expect(new ThemeConflictError('exists').status).toBe(409);

        await saveTheme(owner, { name: 'ConcurrentTheme', main_text_color: '#111111', blur_strength: 2 });

        // Concurrent patchTheme calls on distinct fields serialize without losing either update.
        let sawComposite = false;
        const origRead = repo.read.bind(repo);
        const readSpy = jest.spyOn(repo, 'read').mockImplementation(async (...args) => {
            if (args[1] === 'themes' && args[2] === 'ConcurrentTheme') {
                sawComposite = isCompositeWorldMutationActive(engine, h.handle);
            }
            return origRead(...args);
        });

        await Promise.all([
            patchTheme(owner, 'ConcurrentTheme', { font_scale: 1.2 }),
            patchTheme(owner, 'ConcurrentTheme', { shadow_width: 4 }),
        ]);
        readSpy.mockRestore();
        expect(sawComposite).toBe(true);
        expect(await getTheme(owner, 'ConcurrentTheme')).toEqual({
            name: 'ConcurrentTheme',
            main_text_color: '#111111',
            blur_strength: 2,
            font_scale: 1.2,
            shadow_width: 4,
        });

        await saveTheme(owner, { name: 'OtherUserTheme', main_text_color: '#333333' });

        // Built-in theme rename rejected with ThemeReadOnlyError / 403
        await expect(renameTheme(owner, { oldName: builtinName, newName: 'AttemptedCopy' }))
            .rejects.toBeInstanceOf(ThemeReadOnlyError);
        await request(h.server)
            .post('/api/themes/rename')
            .send({ oldName: builtinName, newName: 'AttemptedCopy' })
            .expect(403);

        // Missing source theme rejected with ThemeNotFoundError / 404
        await expect(renameTheme(owner, { oldName: 'NoSuchTheme', newName: 'Anything' }))
            .rejects.toBeInstanceOf(ThemeNotFoundError);
        await request(h.server)
            .post('/api/themes/rename')
            .send({ oldName: 'NoSuchTheme', newName: 'Anything' })
            .expect(404);

        // Collision with existing user theme or reserved built-in theme rejected with ThemeConflictError / 409
        await expect(renameTheme(owner, { oldName: 'ConcurrentTheme', newName: 'OtherUserTheme' }))
            .rejects.toBeInstanceOf(ThemeConflictError);
        await request(h.server)
            .post('/api/themes/rename')
            .send({ oldName: 'ConcurrentTheme', newName: 'OtherUserTheme' })
            .expect(409);
        await request(h.server)
            .post('/api/themes/rename')
            .send({ oldName: 'ConcurrentTheme', newName: builtinName })
            .expect(409);

        const initialSettings = {
            power_user: {
                theme: 'ConcurrentTheme',
                theme_source: 'user',
                ui_theme: 'ConcurrentTheme',
                char_themes: {
                    'Alice.png': 'ConcurrentTheme',
                    'Bob.png': 'OtherUserTheme',
                },
                theme_overrides: {
                    ConcurrentTheme: { custom_css: 'body { color: cyan; }' },
                    OtherUserTheme: { custom_css: 'body { color: lime; }' },
                },
            },
        };
        await settingsRepo.save(h.handle, initialSettings);

        // Fault injection on delete rolls back new theme doc and settings patch
        const origDelete = repo.delete.bind(repo);
        const delSpy = jest.spyOn(repo, 'delete').mockImplementationOnce(async () => {
            throw new Error('simulated theme delete fault');
        });
        await expect(renameTheme(owner, { oldName: 'ConcurrentTheme', newName: 'RenamedTheme' }))
            .rejects.toThrow('simulated theme delete fault');
        delSpy.mockRestore();
        expect(await repo.get(h.handle, 'themes', 'RenamedTheme')).toBeNull();
        expect(await repo.get(h.handle, 'themes', 'ConcurrentTheme')).not.toBeNull();
        expect((await settingsRepo.get(h.handle)).power_user.theme).toBe('ConcurrentTheme');

        // HTTP POST /api/themes/rename succeeds atomically and returns settingsDelta
        const renameHttpRes = await request(h.server)
            .post('/api/themes/rename')
            .send({ oldName: 'ConcurrentTheme', newName: 'RenamedTheme' })
            .expect(200);
        expect(renameHttpRes.body).toEqual({
            ok: true,
            oldName: 'ConcurrentTheme',
            newName: 'RenamedTheme',
            name: 'RenamedTheme',
            settingsDelta: { operations: expect.any(Array) },
        });

        expect(await repo.get(h.handle, 'themes', 'ConcurrentTheme')).toBeNull();
        expect(await repo.get(h.handle, 'themes', 'RenamedTheme')).toEqual({
            name: 'RenamedTheme',
            main_text_color: '#111111',
            blur_strength: 2,
            font_scale: 1.2,
            shadow_width: 4,
        });

        const liveSettings = await settingsRepo.get(h.handle);
        expect(liveSettings.power_user.theme).toBe('RenamedTheme');
        expect(liveSettings.power_user.theme_source).toBeUndefined();
        expect(liveSettings.power_user.ui_theme).toBe('RenamedTheme');
        expect(liveSettings.power_user.char_themes).toEqual({
            'Alice.png': 'RenamedTheme',
            'Bob.png': 'OtherUserTheme',
        });
        expect(liveSettings.power_user.theme_overrides).toEqual({
            RenamedTheme: { custom_css: 'body { color: cyan; }' },
            OtherUserTheme: { custom_css: 'body { color: lime; }' },
        });
        expect(applyJsonPatch(initialSettings, renameHttpRes.body.settingsDelta.operations)).toEqual(liveSettings);
        void origDelete;
    });
});
