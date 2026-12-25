import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { getConfigValue, reloadConfigCache, setConfigFilePath } from '../src/util.js';
import {
    captureRuntimeConfigBootSnapshot,
    recordCliOverrides,
} from '../src/runtime-config-service.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';

const SAMPLE_CONFIG = `# Server config
dataRoot: ./data
listen: false
port: 8000 # listening port
whitelistMode: true
basicAuthMode: false
enableUserAccounts: false
securityOverride: false
enableServerPlugins: false

# Import settings
whitelistImportDomains:
  - localhost

protocol:
  ipv4: true
  ipv6: false

requestProxy:
  enabled: false
  url: socks5://disk-user:disk-pass@example.com:1080

basicAuthUser:
  username: admin
  password: disk-basic-password
`;

function buildApp({ admin, uploadPath = '' }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: admin ? 'admin' : 'member', admin } };
        if (uploadPath && req.path === '/api/users/import/config') {
            req.file = { path: uploadPath, originalname: 'config.yaml' };
        }
        next();
    });
    app.use('/api/users', usersAdminRouter);
    return app;
}

describe('users-admin /config/structured/{get,save} and config write serialization', () => {
    let tmpDir;
    let configPath;
    const touchedEnvKeys = [
        'LUKER_PORT',
        'SILLYTAVERN_PORT',
        'LUKER_BASICAUTHUSER_PASSWORD',
        'SILLYTAVERN_BASICAUTHUSER_PASSWORD',
        'LUKER_REQUESTPROXY_URL',
        'SILLYTAVERN_REQUESTPROXY_URL',
    ];
    let savedEnv;

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'admin-structured-config-endpoint' }));
        tmpDir = (await scope.directory('luker-admin-structured-config')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
    });

    beforeEach(async () => {
        savedEnv = Object.fromEntries(touchedEnvKeys.map(k => [k, process.env[k]]));
        for (const k of touchedEnvKeys) delete process.env[k];
        recordCliOverrides({});
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        reloadConfigCache();
        captureRuntimeConfigBootSnapshot(configPath);
    });

    afterEach(() => {
        recordCliOverrides({});
        for (const k of touchedEnvKeys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
    });

    test('rejects non-admin users with 403 on structured get and save', async () => {
        const app = buildApp({ admin: false });

        const getRes = await request(app).post('/api/users/config/structured/get').send({});
        expect(getRes.status).toBe(403);

        const saveRes = await request(app).post('/api/users/config/structured/save').send({
            changes: { whitelistImportDomains: ['localhost', 'example.com'] },
        });
        expect(saveRes.status).toBe(403);
    });

    test('raw /config/save rejects non-mapping YAML roots and returns 503 when storage is read-only', async () => {
        const { setReadOnly } = await import('../src/storage/read-only-mode.js');
        const { storageErrorHandler } = await import('../src/middleware/storage-errors.js');
        const app = buildApp({ admin: true });
        app.use(storageErrorHandler);

        for (const badYaml of ['', '- item1\n- item2\n', '42\n']) {
            const res = await request(app).post('/api/users/config/save').send({ content: badYaml });
            expect(res.status).toBe(400);
        }
        const preserved = await fsPromises.readFile(configPath, 'utf8');
        expect(preserved).toBe(SAMPLE_CONFIG);

        setReadOnly(true, 'migration');
        try {
            const roRes = await request(app).post('/api/users/config/save').send({ content: SAMPLE_CONFIG });
            expect(roRes.status).toBe(503);
        } finally {
            setReadOnly(false);
        }
    });

    test('admin structured get returns full state shape with overrides and redacts sensitive external secrets', async () => {
        const envBasicSecret = 'ENV_BASIC_SECRET_SHOULD_NOT_LEAK_9f3c';
        const envProxySecret = 'http://env-user:ENV_PROXY_SECRET_SHOULD_NOT_LEAK_7a1b@proxy.internal:8080';
        const cliProxySecret = 'socks5://cli-user:CLI_PROXY_SECRET_SHOULD_NOT_LEAK_4e2d@cli.internal:1080';

        process.env.LUKER_PORT = '9090';
        process.env.LUKER_BASICAUTHUSER_PASSWORD = envBasicSecret;
        process.env.LUKER_REQUESTPROXY_URL = envProxySecret;
        recordCliOverrides({
            listen: { flag: '--listen', value: true },
            'requestProxy.url': { flag: '--requestProxyUrl', value: cliProxySecret },
        });

        const app = buildApp({ admin: true });
        const res = await request(app).post('/api/users/config/structured/get').send({});

        expect(res.status).toBe(200);
        expect(res.body.path).toBe(path.resolve(configPath));
        expect(res.body.values.port).toBe(8000);
        expect(res.body.effectiveValues.port).toBe(9090);
        expect(res.body.envOverrides.port).toEqual({ envKey: 'LUKER_PORT', value: 9090 });
        expect(res.body.cliOverrides.listen).toEqual({ flag: '--listen', value: true });
        expect(res.body.pendingRestart).toEqual([]);
        expect(res.body.safetyContext).toEqual({ securityOverride: false });

        expect(res.body.envOverrides['basicAuthUser.password']).toEqual({
            envKey: 'LUKER_BASICAUTHUSER_PASSWORD',
            redacted: true,
        });
        expect(res.body.envOverrides['requestProxy.url']).toEqual({
            envKey: 'LUKER_REQUESTPROXY_URL',
            redacted: true,
        });
        expect(res.body.cliOverrides['requestProxy.url']).toEqual({
            flag: '--requestProxyUrl',
            redacted: true,
        });
        expect('basicAuthUser.password' in res.body.effectiveValues).toBe(false);
        expect('requestProxy.url' in res.body.effectiveValues).toBe(false);

        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain(envBasicSecret);
        expect(serialized).not.toContain(envProxySecret);
        expect(serialized).not.toContain(cliProxySecret);
    });

    test('admin structured save applies live changes with comments preserved and updates live config cache', async () => {
        const app = buildApp({ admin: true });
        const res = await request(app).post('/api/users/config/structured/save').send({
            changes: {
                whitelistImportDomains: ['localhost', 'Chub.AI', 'chub.ai'],
            },
        });

        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.appliedKeys).toEqual(['whitelistImportDomains']);
        expect(res.body.restartRequired).toBe(false);
        expect(res.body.restartKeys).toEqual([]);
        expect(res.body.overriddenKeys).toEqual([]);
        expect(res.body.state.values.whitelistImportDomains).toEqual(['localhost', 'chub.ai']);
        expect(getConfigValue('whitelistImportDomains', [])).toEqual(['localhost', 'chub.ai']);

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).toContain('# Server config');
        expect(onDisk).toContain('# Import settings');
        expect(onDisk).toContain('port: 8000 # listening port');
        expect(onDisk).toContain('chub.ai');
    });

    test('admin structured save rejects invalid field values and unsafe cross-field configs with 400', async () => {
        const app = buildApp({ admin: true });
        const beforeDisk = await fsPromises.readFile(configPath, 'utf8');

        const invalidRes = await request(app).post('/api/users/config/structured/save').send({
            changes: { port: 99999 },
        });
        expect(invalidRes.status).toBe(400);
        expect(typeof invalidRes.body.error).toBe('string');
        expect(typeof invalidRes.body.fieldErrors?.port).toBe('string');
        expect(invalidRes.body.codes).toEqual([]);

        const unsafeRes = await request(app).post('/api/users/config/structured/save').send({
            changes: {
                listen: true,
                whitelistMode: false,
                basicAuthMode: false,
                enableUserAccounts: false,
            },
        });
        expect(unsafeRes.status).toBe(400);
        expect(typeof unsafeRes.body.error).toBe('string');
        expect(unsafeRes.body.fieldErrors).toEqual({});
        expect(unsafeRes.body.codes).toEqual(['CONFIG_UNSAFE_NO_AUTH']);

        const noProtocolRes = await request(app).post('/api/users/config/structured/save').send({
            changes: {
                'protocol.ipv4': false,
                'protocol.ipv6': false,
            },
        });
        expect(noProtocolRes.status).toBe(400);
        expect(noProtocolRes.body.codes).toEqual(['CONFIG_UNSAFE_NO_PROTOCOL']);

        const emptyChangesRes = await request(app).post('/api/users/config/structured/save').send({
            changes: {},
        });
        expect(emptyChangesRes.status).toBe(400);
        expect(emptyChangesRes.body.fieldErrors).toEqual({});
        expect(emptyChangesRes.body.codes).toEqual([]);

        const afterDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(afterDisk).toBe(beforeDisk);
    });

    test('admin structured save redacts sensitive restart diffs in pendingRestart', async () => {
        const newProxyUrl = 'socks5://new-user:NEW_PROXY_SECRET_5b8e@new-proxy.internal:1080';
        const app = buildApp({ admin: true });

        const saveRes = await request(app).post('/api/users/config/structured/save').send({
            changes: {
                'requestProxy.enabled': true,
                'requestProxy.url': newProxyUrl,
            },
        });

        expect(saveRes.status).toBe(200);
        expect(saveRes.body.restartRequired).toBe(true);
        expect(saveRes.body.restartKeys).toEqual(['requestProxy.enabled', 'requestProxy.url']);
        const proxyPending = saveRes.body.state.pendingRestart.find(entry => entry.key === 'requestProxy.url');
        expect(proxyPending).toEqual({ key: 'requestProxy.url', redacted: true });
    });

    test('admin raw YAML save reports accurate pendingRestartCount and restartRecommended', async () => {
        const app = buildApp({ admin: true });
        const modifiedYaml = SAMPLE_CONFIG.replace('enableServerPlugins: false', 'enableServerPlugins: true');

        const enableRes = await request(app).post('/api/users/config/save').send({ content: modifiedYaml });
        expect(enableRes.status).toBe(200);
        expect(enableRes.body.ok).toBe(true);
        expect(enableRes.body.pendingRestartCount).toBe(1);
        expect(enableRes.body.restartRecommended).toBe(true);

        const revertRes = await request(app).post('/api/users/config/save').send({ content: SAMPLE_CONFIG });
        expect(revertRes.status).toBe(200);
        expect(revertRes.body.ok).toBe(true);
        expect(revertRes.body.pendingRestartCount).toBe(0);
        expect(revertRes.body.restartRecommended).toBe(false);

        const liveOnlyYaml = `${SAMPLE_CONFIG}\nbackups:\n  common:\n    numberOfBackups: 75\n`;
        const liveRes = await request(app).post('/api/users/config/save').send({ content: liveOnlyYaml });
        expect(liveRes.status).toBe(200);
        expect(liveRes.body.pendingRestartCount).toBe(0);
        expect(liveRes.body.restartRecommended).toBe(false);
    });

    test('admin import config reports accurate pendingRestartCount and restartRecommended', async () => {
        const uploadPath = path.join(tmpDir, 'uploaded-config.yaml');
        const revertUploadPath = path.join(tmpDir, 'uploaded-config-revert.yaml');
        const modifiedYaml = SAMPLE_CONFIG.replace('enableServerPlugins: false', 'enableServerPlugins: true');
        await fsPromises.writeFile(uploadPath, modifiedYaml, 'utf8');
        await fsPromises.writeFile(revertUploadPath, SAMPLE_CONFIG, 'utf8');

        try {
            const res = await request(buildApp({ admin: true, uploadPath })).post('/api/users/import/config').send({});

            expect(res.status).toBe(200);
            expect(res.body.ok).toBe(true);
            expect(res.body.pendingRestartCount).toBe(1);
            expect(res.body.restartRecommended).toBe(true);

            const revertRes = await request(buildApp({ admin: true, uploadPath: revertUploadPath })).post('/api/users/import/config').send({});
            expect(revertRes.status).toBe(200);
            expect(revertRes.body.pendingRestartCount).toBe(0);
            expect(revertRes.body.restartRecommended).toBe(false);
        } finally {
            await fsPromises.rm(uploadPath, { force: true });
            await fsPromises.rm(revertUploadPath, { force: true });
        }
    });

    test('concurrent structured saves serialize through the shared write lock without losing updates', async () => {
        const app = buildApp({ admin: true });
        const [firstRes, secondRes] = await Promise.all([
            request(app).post('/api/users/config/structured/save').send({
                changes: { whitelistImportDomains: ['localhost', 'example.org'] },
            }),
            request(app).post('/api/users/config/structured/save').send({
                changes: { enableServerPlugins: true },
            }),
        ]);

        expect(firstRes.status).toBe(200);
        expect(secondRes.status).toBe(200);

        const stateRes = await request(app).post('/api/users/config/structured/get').send({});
        expect(stateRes.status).toBe(200);
        expect(stateRes.body.values.whitelistImportDomains).toEqual(['localhost', 'example.org']);
        expect(stateRes.body.values.enableServerPlugins).toBe(true);
        expect(stateRes.body.pendingRestart).toEqual([
            { key: 'enableServerPlugins', runningValue: false, pendingValue: true },
        ]);
    });
});
