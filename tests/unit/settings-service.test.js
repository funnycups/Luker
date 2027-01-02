import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { getDefaultPresetFile } from '../../src/content-seeding/index.js';
import { getNamedDocRepo, getSettingsRepo, setReadOnly } from '../../src/storage/index.js';
import { StorageReadOnlyError } from '../../src/storage/errors.js';
import { getConfigEnvKeys } from '../../src/util.js';
import { acquireWriter, getGateState, setDirtyListener } from '../../src/sync/in-progress-gate.js';
import * as themesService from '../../src/themes/service.js';
import { router as usersPrivateRouter } from '../../src/endpoints/users-private.js';
import { router as settingsRouter } from '../../src/endpoints/settings.js';
import * as settingsEndpoint from '../../src/endpoints/settings.js';
import {
    SettingsDomainError,
    SettingsNotFoundError,
    SettingsValidationError,
} from '../../src/settings/errors.js';
import {
    buildSettingsResponse,
    flushSettingsBackups,
    getSettings,
    listSettingsSnapshots,
    loadOrInitializeSettings,
    loadSettingsSnapshot,
    makeSettingsSnapshot,
    patchSettings,
    resetSettings,
    restoreSettingsSnapshot,
    saveSettings,
} from '../../src/settings/service.js';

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

describe('settings domain service', () => {
    afterEach(() => {
        setReadOnly(false);
        setDirtyListener(null);
        jest.restoreAllMocks();
    });

    test('exports typed error hierarchy and legacy endpoint re-exports', () => {
        expect(new SettingsValidationError('bad')).toBeInstanceOf(SettingsDomainError);
        expect(new SettingsNotFoundError('missing')).toBeInstanceOf(SettingsDomainError);
        expect(typeof settingsEndpoint.buildSettingsResponse).toBe('function');
        expect(typeof settingsEndpoint.flushSettingsBackups).toBe('function');
        expect(typeof settingsEndpoint.getSettingsBackupFilePrefix).toBe('function');
    });

    testWithResources('loadOrInitializeSettings seeds fresh users inside runGatedWrite without Express request', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const dirty = [];
        setDirtyListener((info) => dirty.push(info));

        expect(await getSettings(owner)).toBeNull();

        const release = await acquireWriter(h.dirs.root);
        let settled = false;
        const seedPromise = loadOrInitializeSettings(owner).then((doc) => {
            settled = true;
            return doc;
        });
        await until(() => getGateState(h.dirs.root).waitingReaders === 1);
        expect(settled).toBe(false);
        release();

        const doc = await seedPromise;
        expect(doc).toEqual({});
        expect(await getSettings(owner)).toEqual({});
        expect(dirty).toHaveLength(1);
    });

    testWithResources('patchSettings auto-seeds {} on fresh user and schedules async backup drained by flushSettingsBackups', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);

        const res = await patchSettings(owner, [{ op: 'add', path: '/user_name', value: 'FreshUser' }]);
        expect(res).toEqual({ result: 'ok', applied: 1 });
        expect(await getSettings(owner)).toEqual({ user_name: 'FreshUser' });

        await flushSettingsBackups(h.dirs.root);
        const snapshots = await listSettingsSnapshots(owner);
        expect(snapshots).toHaveLength(1);
        const raw = await loadSettingsSnapshot(owner, snapshots[0].name);
        expect(JSON.parse(raw)).toEqual({ user_name: 'FreshUser' });
    });

    testWithResources('automatic backups neither deduplicate against nor prune manually named snapshots', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'fs', mount: () => {} });
        const owner = ownerOf(h);
        const settings = { user_name: 'Alice' };
        const prefix = settingsEndpoint.getSettingsBackupFilePrefix(h.handle);
        const manual = [`${prefix}manual.json`, `${prefix}manual_20000101-000000.json`];
        const oldAutomatic = `${prefix}20000101-000000.json`;
        fs.mkdirSync(h.dirs.backups, { recursive: true });
        for (const name of manual) {
            fs.writeFileSync(path.join(h.dirs.backups, name), JSON.stringify(settings, null, 4));
        }
        fs.writeFileSync(path.join(h.dirs.backups, oldAutomatic), '{}');

        const envKeys = getConfigEnvKeys('backups.common.numberOfBackups');
        const savedEnv = envKeys.map(key => [key, process.env[key]]);
        try {
            for (const key of envKeys) delete process.env[key];
            process.env.LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';

            await saveSettings(owner, settings);
            await flushSettingsBackups(h.dirs.root);
        } finally {
            for (const [key, value] of savedEnv) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }

        const names = (await listSettingsSnapshots(owner)).map(snapshot => snapshot.name).sort();
        expect(names).toEqual([expect.stringMatching(new RegExp(`^${prefix}\\d{8}-\\d{6}\\.json$`)), ...manual].sort());
        expect(names).not.toContain(oldAutomatic);
        expect(await loadSettingsSnapshot(owner, manual[1])).toBe(JSON.stringify(settings, null, 4));
    });

    testWithResources('large autosave compares exact bytes across Unicode chunk boundaries', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'fs', mount: () => {} });
        const owner = ownerOf(h);
        const prefix = JSON.stringify({ script: '' }, null, 4).indexOf('""') + 1;
        const script = 'a'.repeat(65535 - prefix) + '🌐' + '界'.repeat(70000) + 'a';
        const original = JSON.stringify({ script }, null, 4);
        const previous = settingsEndpoint.getSettingsBackupFilePrefix(h.handle) + '20000101-000000.json';
        fs.mkdirSync(h.dirs.backups, { recursive: true });
        fs.writeFileSync(path.join(h.dirs.backups, previous), original);
        await saveSettings(owner, { script });
        await flushSettingsBackups(h.dirs.root);
        expect(await listSettingsSnapshots(owner)).toHaveLength(1);

        const changed = script.slice(0, -1) + 'b';
        await saveSettings(owner, { script: changed });
        await flushSettingsBackups(h.dirs.root);
        const snapshots = await listSettingsSnapshots(owner);
        expect(snapshots).toHaveLength(2);
        expect(await loadSettingsSnapshot(owner, previous)).toBe(original);
        const latest = snapshots.find(s => s.name !== previous);
        expect(JSON.parse(await loadSettingsSnapshot(owner, latest.name))).toEqual({ script: changed });
    });

    testWithResources('resetSettings and POST /api/users/reset-settings reset DB settings in SQLite mode', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/users', usersPrivateRouter); },
        });
        const owner = ownerOf(h);
        const canonicalDefaults = getDefaultPresetFile('settings.json');
        expect(canonicalDefaults && typeof canonicalDefaults === 'object').toBe(true);

        await saveSettings(owner, { user_name: 'CustomBeforeReset', custom_flag: true });
        await resetSettings(owner);
        expect(await getSettings(owner)).toEqual(canonicalDefaults);

        await saveSettings(owner, { user_name: 'CustomBeforeHttpReset', custom_flag: true });
        await request(h.server)
            .post('/api/users/reset-settings')
            .send({})
            .expect(204);
        expect(await getSettings(owner)).toEqual(canonicalDefaults);
        await flushSettingsBackups(h.dirs.root);
    });

    testWithResources('async snapshot list, make, load, and restore validate names and restore through SettingsRepo', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);

        await saveSettings(owner, { user_name: 'v1' });
        await makeSettingsSnapshot(owner);
        const snaps = await listSettingsSnapshots(owner);
        expect(snaps).toHaveLength(1);
        expect(snaps[0]).toEqual(expect.objectContaining({
            name: expect.stringMatching(/^settings_/),
            size: expect.any(Number),
            date: expect.any(Number),
        }));

        await saveSettings(owner, { user_name: 'v2' });
        await restoreSettingsSnapshot(owner, snaps[0].name);
        expect(await getSettings(owner)).toEqual({ user_name: 'v1' });

        await expect(loadSettingsSnapshot(owner, '../evil.json')).rejects.toBeInstanceOf(SettingsValidationError);
        await expect(loadSettingsSnapshot(owner, `settings_${h.handle}_missing.json`)).rejects.toBeInstanceOf(SettingsNotFoundError);

        const corruptName = `settings_${h.handle}_corrupt.json`;
        fs.writeFileSync(path.join(h.dirs.backups, corruptName), '{broken', 'utf8');
        await expect(restoreSettingsSnapshot(owner, corruptName)).rejects.toBeInstanceOf(SettingsValidationError);
        await flushSettingsBackups(h.dirs.root);
    });

    testWithResources('buildSettingsResponse delegates theme loading to themes/service.js:loadThemesForSettings', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        await getSettingsRepo().save(h.handle, { power_user: { theme: 'ServiceTheme' } });
        await getNamedDocRepo().save(h.handle, 'themes', 'ServiceTheme', { name: 'ServiceTheme', main_text_color: '#abcdef' });

        const expectedThemes = await themesService.loadThemesForSettings(owner, {
            includeContents: false,
            selectedThemeName: 'ServiceTheme',
        });
        const result = await buildSettingsResponse(owner, { includeThemeContents: false });

        expect(result.themes).toEqual(expectedThemes.themes);
        expect(result.theme_directory).toEqual(expectedThemes.theme_directory);
        expect(result.themes.find(t => t.name === 'ServiceTheme')?.main_text_color).toBe('#abcdef');
        expect(result.theme_directory.user).toContain('ServiceTheme');
    });

    testWithResources('ungated HTTP read endpoints gate lazy initial seeding and leave warm reads lock-free', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/settings', settingsRouter); },
        });
        const dirty = [];
        setDirtyListener((info) => dirty.push(info));

        const release = await acquireWriter(h.dirs.root);
        let settled = false;
        let sawWaitingReader = false;
        const coldReq = request(h.server)
            .get('/api/settings/fields')
            .query({ account: h.handle })
            .then((res) => {
                settled = true;
                return res;
            });

        await until(() => settled || getGateState(h.dirs.root).waitingReaders === 1);
        sawWaitingReader = getGateState(h.dirs.root).waitingReaders === 1;
        try {
            expect(sawWaitingReader).toBe(true);
            expect(settled).toBe(false);
            expect(await getSettingsRepo().get(h.handle)).toBeNull();
        } finally {
            release();
        }

        const coldRes = await coldReq;
        expect(coldRes.status).toBe(200);
        expect(await getSettingsRepo().get(h.handle)).toEqual({});
        expect(dirty).toHaveLength(1);

        // Warm read must NOT acquire the sync write gate even while a writer holds it.
        const releaseWarm = await acquireWriter(h.dirs.root);
        try {
            const warmRes = await request(h.server)
                .get('/api/settings/fields')
                .query({ account: h.handle })
                .expect(200);
            expect(warmRes.status).toBe(200);
            expect(getGateState(h.dirs.root).waitingReaders).toBe(0);
            expect(dirty).toHaveLength(1);
        } finally {
            releaseWarm();
        }
    });

    testWithResources('makeSettingsSnapshot honors syncGate and read-only mode on service and HTTP route', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/settings', settingsRouter); },
        });
        const owner = ownerOf(h);
        // Seed directly via repo so saveSettings' leading-edge autosave throttle does not race the zero-snapshot assertion.
        await getSettingsRepo().save(h.handle, { user_name: 'SnapOwner' });

        // Read-only blocks direct service call and maps HTTP POST /make-snapshot to 503.
        setReadOnly(true);
        try {
            await expect(makeSettingsSnapshot(owner)).rejects.toThrow(StorageReadOnlyError);
            const roRes = await request(h.server)
                .post('/api/settings/make-snapshot')
                .send({});
            expect(roRes.status).toBe(503);
            expect(roRes.body).toEqual(expect.objectContaining({ error: 'storage_read_only' }));
            expect(await listSettingsSnapshots(owner)).toHaveLength(0);
        } finally {
            setReadOnly(false);
        }

        // syncGate: true waits behind an active writer.
        const release = await acquireWriter(h.dirs.root);
        let settled = false;
        const snapPromise = makeSettingsSnapshot(owner, { syncGate: true }).then(() => {
            settled = true;
        });
        await until(() => settled || getGateState(h.dirs.root).waitingReaders === 1);
        try {
            expect(getGateState(h.dirs.root).waitingReaders).toBe(1);
            expect(settled).toBe(false);
        } finally {
            release();
        }

        await snapPromise;
        expect(await listSettingsSnapshots(owner)).toHaveLength(1);
        await flushSettingsBackups(h.dirs.root);
    });
});
