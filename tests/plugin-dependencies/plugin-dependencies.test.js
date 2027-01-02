import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as usersAdminRouter } from '../../src/endpoints/users-admin.js';
import { getPluginDependencyStatus, installPluginDependencies } from '../../src/plugin-dependencies.js';
import { getConfigFilePath, reloadConfigCache, setConfigFilePath } from '../../src/util/config.js';

const require = createRequire(import.meta.url);
const roots = [];

function makePlugin(packageJson) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-deps-'));
    roots.push(root);
    if (packageJson !== undefined) {
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(packageJson));
    }
    return root;
}

afterEach(() => {
    while (roots.length) {
        fs.rmSync(roots.pop(), { recursive: true, force: true });
    }
});

describe('getPluginDependencyStatus', () => {
    test('no package.json means no dependencies', () => {
        const root = makePlugin(undefined);
        expect(getPluginDependencyStatus(root)).toEqual({
            hasDependencies: false,
            declared: [],
            required: [],
            optional: [],
            missing: [],
            missingRequired: [],
            missingOptional: [],
            needsInstall: false,
        });
    });

    test('package.json without dependencies needs nothing', () => {
        const root = makePlugin({ name: 'x', version: '1.0.0' });
        expect(getPluginDependencyStatus(root).needsInstall).toBe(false);
    });

    test('declared dependency with no node_modules is missing', () => {
        const root = makePlugin({ dependencies: { dayjs: '^1.11.13' } });
        expect(getPluginDependencyStatus(root)).toEqual({
            hasDependencies: true,
            declared: ['dayjs'],
            required: ['dayjs'],
            optional: [],
            missing: ['dayjs'],
            missingRequired: ['dayjs'],
            missingOptional: [],
            needsInstall: true,
        });
    });

    test('installed dependency is not missing', () => {
        const root = makePlugin({ dependencies: { dayjs: '^1.11.13' } });
        const installed = path.join(root, 'node_modules', 'dayjs');
        fs.mkdirSync(installed, { recursive: true });
        fs.writeFileSync(path.join(installed, 'package.json'), '{}');
        expect(getPluginDependencyStatus(root)).toEqual({
            hasDependencies: true,
            declared: ['dayjs'],
            required: ['dayjs'],
            optional: [],
            missing: [],
            missingRequired: [],
            missingOptional: [],
            needsInstall: false,
        });
    });

    test('optional-only dependencies report missingOptional without marking needsInstall', () => {
        const root = makePlugin({ optionalDependencies: { 'tiny-dep': '1.0.0' } });
        expect(getPluginDependencyStatus(root)).toEqual({
            hasDependencies: true,
            declared: ['tiny-dep'],
            required: [],
            optional: ['tiny-dep'],
            missing: ['tiny-dep'],
            missingRequired: [],
            missingOptional: ['tiny-dep'],
            needsInstall: false,
        });
    });

    test('overlapping declarations classify shared packages as optional and separate required missing', () => {
        const root = makePlugin({
            dependencies: { required: '1.0.0', shared: '1.0.0' },
            optionalDependencies: { shared: '2.0.0', optional: '1.0.0' },
            devDependencies: { development: '1.0.0' },
        });
        for (const name of ['optional', 'shared']) {
            const installed = path.join(root, 'node_modules', name);
            fs.mkdirSync(installed, { recursive: true });
            fs.writeFileSync(path.join(installed, 'package.json'), '{}');
        }
        expect(getPluginDependencyStatus(root)).toEqual({
            hasDependencies: true,
            declared: ['optional', 'required', 'shared'],
            required: ['required'],
            optional: ['optional', 'shared'],
            missing: ['required'],
            missingRequired: ['required'],
            missingOptional: [],
            needsInstall: true,
        });
    });
});

function makeInstalledFixture(dependencyField = 'dependencies') {
    const pluginsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-install-'));
    roots.push(pluginsPath);
    const dep = path.join(pluginsPath, 'tiny-dep');
    fs.mkdirSync(dep, { recursive: true });
    fs.writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'tiny-dep', version: '1.0.0', main: 'index.js' }));
    fs.writeFileSync(path.join(dep, 'index.js'), 'module.exports = { value: 42 };');

    const plugin = path.join(pluginsPath, 'demo-plugin');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({
        name: 'demo-plugin', version: '1.0.0', type: 'commonjs', main: 'index.js',
        [dependencyField]: { 'tiny-dep': `file:${dep}` },
    }));
    fs.writeFileSync(path.join(plugin, 'index.js'), 'module.exports = require("tiny-dep");');
    return pluginsPath;
}

describe('installPluginDependencies', () => {
    test.each([{}, { forceManager: 'arborist' }])('installs optional-only dependencies with %j', async (options) => {
        const pluginsPath = makeInstalledFixture('optionalDependencies');
        const result = await installPluginDependencies(pluginsPath, 'demo-plugin', options);
        expect(result.installed).toBe(true);
        expect(result.manager).toBe(options.forceManager || 'npm');
        expect(getPluginDependencyStatus(result.path)).toEqual({
            hasDependencies: true,
            declared: ['tiny-dep'],
            required: [],
            optional: ['tiny-dep'],
            missing: [],
            missingRequired: [],
            missingOptional: [],
            needsInstall: false,
        });
        expect(require(path.join(result.path, 'index.js')).value).toBe(42);
    }, 120000);

    test.each([{}, { forceManager: 'arborist' }])('installs required dependencies while tolerating skipped optional dependencies with %j', async (options) => {
        const pluginsPath = makeInstalledFixture('dependencies');
        const optDep = path.join(pluginsPath, 'os-incompatible-opt');
        fs.mkdirSync(optDep, { recursive: true });
        fs.writeFileSync(path.join(optDep, 'package.json'), JSON.stringify({
            name: 'os-incompatible-opt',
            version: '1.0.0',
            os: ['__luker_nonexistent_os__'],
        }));

        const pluginPkgPath = path.join(pluginsPath, 'demo-plugin', 'package.json');
        const pluginPkg = JSON.parse(fs.readFileSync(pluginPkgPath, 'utf8'));
        pluginPkg.optionalDependencies = { 'os-incompatible-opt': `file:${optDep}` };
        fs.writeFileSync(pluginPkgPath, JSON.stringify(pluginPkg));

        const first = await installPluginDependencies(pluginsPath, 'demo-plugin', options);
        expect(first.installed).toBe(true);
        expect(first.manager).toBe(options.forceManager || 'npm');
        expect(getPluginDependencyStatus(first.path)).toEqual({
            hasDependencies: true,
            declared: ['os-incompatible-opt', 'tiny-dep'],
            required: ['tiny-dep'],
            optional: ['os-incompatible-opt'],
            missing: ['os-incompatible-opt'],
            missingRequired: [],
            missingOptional: ['os-incompatible-opt'],
            needsInstall: false,
        });
        expect(require(path.join(first.path, 'index.js')).value).toBe(42);

        const second = await installPluginDependencies(pluginsPath, 'demo-plugin', options);
        expect(second.installed).toBe(false);
        expect(second.manager).toBe(options.forceManager || 'npm');
        expect(getPluginDependencyStatus(second.path).missingOptional).toEqual(['os-incompatible-opt']);
    }, 120000);

    test('installs declared dependencies and reports the manager', async () => {
        const pluginsPath = makeInstalledFixture();
        const result = await installPluginDependencies(pluginsPath, 'demo-plugin');
        expect(result.directory).toBe('demo-plugin');
        expect(['npm', 'arborist']).toContain(result.manager);
        expect(result.installed).toBe(true);
        expect(getPluginDependencyStatus(result.path).needsInstall).toBe(false);
        const resolved = require(path.join(result.path, 'node_modules', 'tiny-dep', 'index.js'));
        expect(resolved.value).toBe(42);
    }, 120000);

    test('installs declared dependencies with arborist when npm is unavailable', async () => {
        const pluginsPath = makeInstalledFixture();
        const result = await installPluginDependencies(pluginsPath, 'demo-plugin', { forceManager: 'arborist' });
        expect(result.directory).toBe('demo-plugin');
        expect(result.manager).toBe('arborist');
        expect(result.installed).toBe(true);
        expect(getPluginDependencyStatus(result.path).needsInstall).toBe(false);
        const resolved = require(path.join(result.path, 'node_modules', 'tiny-dep', 'index.js'));
        expect(resolved.value).toBe(42);
    }, 120000);

    test.each([{}, { forceManager: 'arborist' }])('skips lifecycle postinstall scripts during dependency install with %j', async (options) => {
        const pluginsPath = makeInstalledFixture();
        const pluginMarker = path.join(pluginsPath, 'plugin-postinstall.marker');
        const depMarker = path.join(pluginsPath, 'dep-postinstall.marker');

        const depDir = path.join(pluginsPath, 'tiny-dep');
        fs.writeFileSync(path.join(depDir, 'postinstall.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(depMarker)}, 'ran');\n`);
        const depPkgPath = path.join(depDir, 'package.json');
        const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
        depPkg.scripts = { postinstall: 'node postinstall.cjs' };
        fs.writeFileSync(depPkgPath, JSON.stringify(depPkg));

        const pluginDir = path.join(pluginsPath, 'demo-plugin');
        fs.writeFileSync(path.join(pluginDir, 'postinstall.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(pluginMarker)}, 'ran');\n`);
        const pluginPkgPath = path.join(pluginDir, 'package.json');
        const pluginPkg = JSON.parse(fs.readFileSync(pluginPkgPath, 'utf8'));
        pluginPkg.scripts = { postinstall: 'node postinstall.cjs' };
        fs.writeFileSync(pluginPkgPath, JSON.stringify(pluginPkg));

        const result = await installPluginDependencies(pluginsPath, 'demo-plugin', options);
        expect(result.installed).toBe(true);
        expect(result.manager).toBe(options.forceManager || 'npm');
        expect(fs.existsSync(pluginMarker)).toBe(false);
        expect(fs.existsSync(depMarker)).toBe(false);
        expect(require(path.join(result.path, 'node_modules', 'tiny-dep', 'index.js')).value).toBe(42);
    }, 120000);

    test('rejects a directory that escapes the plugins root', async () => {
        const pluginsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-escape-'));
        roots.push(pluginsPath);
        await expect(installPluginDependencies(pluginsPath, '..')).rejects.toMatchObject({
            statusCode: 400,
            message: expect.stringMatching(/escapes/),
        });
    });

    test('rejects a dot directory with 400', async () => {
        const pluginsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-dot-'));
        roots.push(pluginsPath);
        await expect(installPluginDependencies(pluginsPath, '.')).rejects.toMatchObject({ statusCode: 400 });
    });

    test('rejects a missing plugin directory with 404', async () => {
        const pluginsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-missing-'));
        roots.push(pluginsPath);
        await expect(installPluginDependencies(pluginsPath, 'nope')).rejects.toMatchObject({ statusCode: 404 });
    });

    test('rejects a missing plugin directory name with 400', async () => {
        const pluginsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-noname-'));
        roots.push(pluginsPath);
        await expect(installPluginDependencies(pluginsPath, '   ')).rejects.toMatchObject({ statusCode: 400 });
    });
});

describe('users-admin /plugins/* enableServerPlugins guard', () => {
    const ENV_KEYS = ['LUKER_ENABLE_SERVER_PLUGINS', 'SILLYTAVERN_ENABLE_SERVER_PLUGINS', 'LUKER_ENABLESERVERPLUGINS', 'SILLYTAVERN_ENABLESERVERPLUGINS'];
    let savedConfigPath;
    let savedEnv;
    let configDir;

    function buildAdminApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'admin', admin: true } };
            next();
        });
        app.use('/api/users', usersAdminRouter);
        return app;
    }

    function writeConfig(enableServerPlugins) {
        const cfgPath = path.join(configDir, 'config.yaml');
        fs.writeFileSync(cfgPath, `enableServerPlugins: ${enableServerPlugins ? 'true' : 'false'}\n`, 'utf8');
        setConfigFilePath(cfgPath);
        reloadConfigCache();
    }

    beforeEach(() => {
        savedConfigPath = getConfigFilePath();
        savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
        for (const key of ENV_KEYS) {
            delete process.env[key];
        }
        configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-guard-cfg-'));
        roots.push(configDir);
    });

    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        if (savedConfigPath) {
            setConfigFilePath(savedConfigPath);
            reloadConfigCache();
        }
    });

    test('returns 403 for install, update, and install-dependencies while keeping list and delete accessible when disabled', async () => {
        writeConfig(false);
        const app = buildAdminApp();

        for (const [route, body] of [
            ['/api/users/plugins/install', { repoUrl: 'https://example.com/plugin.git' }],
            ['/api/users/plugins/install', {}],
            ['/api/users/plugins/update', { directory: 'demo-plugin' }],
            ['/api/users/plugins/update', {}],
            ['/api/users/plugins/install-dependencies', { directory: 'demo-plugin' }],
            ['/api/users/plugins/install-dependencies', {}],
        ]) {
            const res = await request(app).post(route).send(body);
            expect(res.status).toBe(403);
            expect(typeof res.body?.error).toBe('string');
            expect(res.body.error.length).toBeGreaterThan(0);
        }

        const listRes = await request(app).post('/api/users/plugins/list').send({});
        expect(listRes.status).toBe(200);
        expect(listRes.body).toMatchObject({ ok: true, enabled: false });
        expect(Array.isArray(listRes.body.plugins)).toBe(true);

        const deleteMissingArg = await request(app).post('/api/users/plugins/delete').send({});
        expect(deleteMissingArg.status).toBe(400);

        const deleteMissingDir = await request(app).post('/api/users/plugins/delete').send({ directory: 'nonexistent-plugin-for-guard-test' });
        expect(deleteMissingDir.status).toBe(404);
    });

    test('allows install, update, and install-dependencies to pass guard when enableServerPlugins is true', async () => {
        writeConfig(true);
        const app = buildAdminApp();

        const listRes = await request(app).post('/api/users/plugins/list').send({});
        expect(listRes.status).toBe(200);
        expect(listRes.body).toMatchObject({ ok: true, enabled: true });

        for (const route of [
            '/api/users/plugins/install',
            '/api/users/plugins/update',
            '/api/users/plugins/install-dependencies',
        ]) {
            const res = await request(app).post(route).send({});
            expect(res.status).toBe(400);
        }
    });
});
