import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import storage from 'node-persist';
import request from 'supertest';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { getConfigValue, reloadConfigCache, setConfigFilePath } from '../src/util.js';
import { initUserStorage, toKey } from '../src/users.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';

const SAMPLE_CONFIG = `# Server config
dataRoot: ./data
listen: false
whitelistMode: true

# Backup section
backups:
  allowFullDataBackup: true
  common:
    numberOfBackups: 50 # per-chat retention
  chat:
    enabled: true
    checkIntegrity: true
    maxTotalBackups: -1
    throttleInterval: 10000
`;

function buildApp({ admin }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: admin ? 'admin' : 'member', admin } };
        next();
    });
    app.use('/api/users', usersAdminRouter);
    return app;
}

describe('users-admin /backups/config/{get,save}', () => {
    let tmpDir;
    let configPath;
    const touchedEnvKeys = [
        'LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS',
        'SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS',
    ];
    let savedEnv;

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'admin-backup-config-endpoint' }));
        tmpDir = (await scope.directory('luker-admin-backups')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
    });

    beforeEach(async () => {
        savedEnv = Object.fromEntries(touchedEnvKeys.map(k => [k, process.env[k]]));
        for (const k of touchedEnvKeys) delete process.env[k];
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        reloadConfigCache();
    });

    afterEach(() => {
        for (const k of touchedEnvKeys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
    });

    test('rejects non-admin users with 403 on get and save', async () => {
        const app = buildApp({ admin: false });
        const getRes = await request(app).post('/api/users/backups/config/get').send({});
        expect(getRes.status).toBe(403);

        const saveRes = await request(app).post('/api/users/backups/config/save').send({
            allowFullDataBackup: true,
            common: { numberOfBackups: 10 },
            chat: { enabled: true, checkIntegrity: true, maxTotalBackups: -1, throttleInterval: 10000 },
        });
        expect(saveRes.status).toBe(403);
    });

    test('admin get returns fileConfig, effectiveConfig, and active envOverrides', async () => {
        process.env.LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS = '7';
        const app = buildApp({ admin: true });

        const res = await request(app).post('/api/users/backups/config/get').send({});
        expect(res.status).toBe(200);
        expect(res.body.fileConfig.common.numberOfBackups).toBe(50);
        expect(res.body.effectiveConfig.common.numberOfBackups).toBe(7);
        expect(res.body.envOverrides).toEqual({
            'backups.common.numberOfBackups': {
                envKey: 'LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS',
                value: 7,
            },
        });
    });

    test('admin save persists to config.yaml with comments preserved and reloads cache immediately', async () => {
        const app = buildApp({ admin: true });
        const payload = {
            allowFullDataBackup: false,
            common: { numberOfBackups: 12 },
            chat: {
                enabled: false,
                checkIntegrity: false,
                maxTotalBackups: 40,
                throttleInterval: 2500,
            },
        };

        const res = await request(app).post('/api/users/backups/config/save').send(payload);
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.fileConfig).toEqual(payload);
        expect(res.body.effectiveConfig).toEqual(payload);

        // Live cache was reloaded immediately without server restart.
        expect(getConfigValue('backups.common.numberOfBackups', 50, 'number')).toBe(12);
        expect(getConfigValue('backups.chat.enabled', true, 'boolean')).toBe(false);
        expect(getConfigValue('backups.chat.maxTotalBackups', -1, 'number')).toBe(40);
        expect(getConfigValue('backups.chat.throttleInterval', 10000, 'number')).toBe(2500);
        expect(getConfigValue('backups.allowFullDataBackup', true, 'boolean')).toBe(false);

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).toContain('# Server config');
        expect(onDisk).toContain('# Backup section');
        expect(onDisk).toMatch(/numberOfBackups: 12[^\n]*# per-chat retention/);
    });

    test.each([
        ['negative numberOfBackups', { allowFullDataBackup: true, common: { numberOfBackups: -1 }, chat: { enabled: true, checkIntegrity: true, maxTotalBackups: -1, throttleInterval: 10000 } }],
        ['float throttleInterval', { allowFullDataBackup: true, common: { numberOfBackups: 50 }, chat: { enabled: true, checkIntegrity: true, maxTotalBackups: -1, throttleInterval: 12.5 } }],
        ['string boolean', { allowFullDataBackup: 'false', common: { numberOfBackups: 50 }, chat: { enabled: true, checkIntegrity: true, maxTotalBackups: -1, throttleInterval: 10000 } }],
        ['maxTotalBackups below -1', { allowFullDataBackup: true, common: { numberOfBackups: 50 }, chat: { enabled: true, checkIntegrity: true, maxTotalBackups: -2, throttleInterval: 10000 } }],
    ])('admin save rejects invalid payload (%s) with 400 and leaves disk/cache untouched', async (_label, badPayload) => {
        const app = buildApp({ admin: true });
        const beforeDisk = await fsPromises.readFile(configPath, 'utf8');

        const res = await request(app).post('/api/users/backups/config/save').send(badPayload);
        expect(res.status).toBe(400);
        expect(typeof res.body.error).toBe('string');
        expect(res.body.error.length).toBeGreaterThan(0);

        const afterDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(afterDisk).toBe(beforeDisk);
        expect(getConfigValue('backups.common.numberOfBackups', 50, 'number')).toBe(50);
    });

    test('admin save returns 400 with safety codes and does not write when config.yaml is unsafe', async () => {
        const unsafeConfig = [
            'dataRoot: ./data',
            'listen: true',
            'whitelistMode: false',
            'basicAuthMode: false',
            'enableUserAccounts: false',
            'securityOverride: false',
            'backups:',
            '  common:',
            '    numberOfBackups: 50',
            '',
        ].join('\n');
        await fsPromises.writeFile(configPath, unsafeConfig, 'utf8');
        reloadConfigCache();

        const app = buildApp({ admin: true });
        const res = await request(app).post('/api/users/backups/config/save').send({
            allowFullDataBackup: true,
            common: { numberOfBackups: 25 },
            chat: { enabled: true, checkIntegrity: true, maxTotalBackups: -1, throttleInterval: 10000 },
        });
        expect(res.status).toBe(400);
        expect(res.body.codes).toEqual(['CONFIG_UNSAFE_NO_AUTH']);

        const afterDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(afterDisk).toBe(unsafeConfig);
    });
});

describe('users-admin /backups/prune', () => {
    let tmpDir;
    let configPath;
    let dataRoot;
    const touchedEnvKeys = [
        'LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS',
        'SILLYTAVERN_BACKUPS_COMMON_NUMBEROFBACKUPS',
        'LUKER_BACKUPS_CHAT_ENABLED',
        'LUKER_BACKUPS_CHAT_MAXTOTALBACKUPS',
    ];
    let savedEnv;
    let prevDataRoot;

    async function writeTimedFile(dir, name, content, mtimeMs) {
        await fsPromises.mkdir(dir, { recursive: true });
        const filePath = path.join(dir, name);
        await fsPromises.writeFile(filePath, content, 'utf8');
        await fsPromises.utimes(filePath, mtimeMs / 1000, mtimeMs / 1000);
    }

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'admin-backup-prune-endpoint' }));
        tmpDir = (await scope.directory('luker-admin-prune')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        dataRoot = path.join(tmpDir, 'data');
        await fsPromises.mkdir(dataRoot, { recursive: true });
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
        prevDataRoot = globalThis.DATA_ROOT;
        globalThis.DATA_ROOT = dataRoot;
        await initUserStorage(dataRoot);
        await storage.setItem(toKey('alice'), { handle: 'alice', name: 'Alice', admin: false, enabled: true });
    });

    beforeEach(async () => {
        savedEnv = Object.fromEntries(touchedEnvKeys.map(k => [k, process.env[k]]));
        for (const k of touchedEnvKeys) delete process.env[k];
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        reloadConfigCache();
        await fsPromises.rm(path.join(dataRoot, 'default-user', 'backups'), { recursive: true, force: true });
        await fsPromises.rm(path.join(dataRoot, 'alice', 'backups'), { recursive: true, force: true });
    });

    afterEach(() => {
        for (const k of touchedEnvKeys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
    });

    afterAll(() => {
        if (prevDataRoot !== undefined) {
            globalThis.DATA_ROOT = prevDataRoot;
        }
    });

    test('rejects non-admin users with 403 and invalid dryRun with 400', async () => {
        const memberRes = await request(buildApp({ admin: false })).post('/api/users/backups/prune').send({});
        expect(memberRes.status).toBe(403);

        const badRes = await request(buildApp({ admin: true })).post('/api/users/backups/prune').send({ dryRun: 'true' });
        expect(badRes.status).toBe(400);
    });

    test('previews and prunes across all users using active effective limits including env overrides', async () => {
        const defaultBackups = path.join(dataRoot, 'default-user', 'backups');
        const aliceBackups = path.join(dataRoot, 'alice', 'backups');

        await writeTimedFile(defaultBackups, 'chat_hero_20260101-100000.jsonl', 'h-old', 1000);
        await writeTimedFile(defaultBackups, 'chat_hero_20260101-110000.jsonl', 'h-new', 2000);
        await writeTimedFile(defaultBackups, 'settings_default-user_20260101-100000.json', '{"s":1}', 1000);
        await writeTimedFile(defaultBackups, 'settings_default-user_20260101-110000.json', '{"s":2}', 2000);
        await writeTimedFile(defaultBackups, 'secrets_migration_1700000000000.json', '{}', 500);
        await writeTimedFile(aliceBackups, 'chat_bob_20260101-100000.jsonl', 'b-old', 1000);
        await writeTimedFile(aliceBackups, 'chat_bob_20260101-110000.jsonl', 'b-new', 2000);

        process.env.LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS = '1';
        const app = buildApp({ admin: true });

        const dryRes = await request(app).post('/api/users/backups/prune').send({ dryRun: true });
        expect(dryRes.status).toBe(200);
        expect(dryRes.body).toEqual({
            ok: true,
            dryRun: true,
            deletedCount: 3,
            freedBytes: Buffer.byteLength('h-old') + Buffer.byteLength('{"s":1}') + Buffer.byteLength('b-old'),
            chatDeletedCount: 2,
            settingsDeletedCount: 1,
            usersProcessed: 2,
            limits: { numberOfBackups: 1, maxTotalChatBackups: -1 },
        });
        expect((await fsPromises.readdir(defaultBackups))).toHaveLength(5);

        const liveRes = await request(app).post('/api/users/backups/prune').send({ dryRun: false });
        expect(liveRes.status).toBe(200);
        expect(liveRes.body).toMatchObject({
            ok: true,
            dryRun: false,
            deletedCount: 3,
            chatDeletedCount: 2,
            settingsDeletedCount: 1,
            usersProcessed: 2,
            limits: { numberOfBackups: 1, maxTotalChatBackups: -1 },
        });

        expect((await fsPromises.readdir(defaultBackups)).sort()).toEqual([
            'chat_hero_20260101-110000.jsonl',
            'secrets_migration_1700000000000.json',
            'settings_default-user_20260101-110000.json',
        ]);
        expect((await fsPromises.readdir(aliceBackups)).sort()).toEqual([
            'chat_bob_20260101-110000.jsonl',
        ]);
    });

    test('applies maxTotalChatBackups only when backups.chat.enabled is true', async () => {
        const defaultBackups = path.join(dataRoot, 'default-user', 'backups');
        await writeTimedFile(defaultBackups, 'chat_c1_20260101-100000.jsonl', 'c1', 1000);
        await writeTimedFile(defaultBackups, 'chat_c2_20260101-110000.jsonl', 'c2', 2000);

        process.env.LUKER_BACKUPS_COMMON_NUMBEROFBACKUPS = '5';
        process.env.LUKER_BACKUPS_CHAT_MAXTOTALBACKUPS = '1';
        process.env.LUKER_BACKUPS_CHAT_ENABLED = 'false';

        const disabledRes = await request(buildApp({ admin: true })).post('/api/users/backups/prune').send({ dryRun: true });
        expect(disabledRes.status).toBe(200);
        expect(disabledRes.body.limits).toEqual({ numberOfBackups: 5, maxTotalChatBackups: -1 });
        expect(disabledRes.body.deletedCount).toBe(0);

        process.env.LUKER_BACKUPS_CHAT_ENABLED = 'true';
        const enabledRes = await request(buildApp({ admin: true })).post('/api/users/backups/prune').send({ dryRun: false });
        expect(enabledRes.status).toBe(200);
        expect(enabledRes.body.limits).toEqual({ numberOfBackups: 5, maxTotalChatBackups: 1 });
        expect(enabledRes.body.chatDeletedCount).toBe(1);
        expect((await fsPromises.readdir(defaultBackups))).toEqual(['chat_c2_20260101-110000.jsonl']);
    });
});
