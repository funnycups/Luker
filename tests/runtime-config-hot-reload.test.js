import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import yaml from 'yaml';

import { testWithResources } from './harness/jest.js';

const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'];
const ORIGINAL_CONSOLE = Object.fromEntries(CONSOLE_METHODS.map((method) => [method, globalThis.console[method]]));

/** @type {string[]} */
const tempDirs = [];
/** @type {http.Server[]} */
const activeServers = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function writeConfig(configPath, data) {
    fs.writeFileSync(configPath, yaml.stringify(data), 'utf8');
}

async function createTempConfig(initialData) {
    const dir = makeTempDir('luker-hot-reload-cfg-');
    const configPath = path.join(dir, 'config.yaml');
    writeConfig(configPath, initialData);
    return configPath;
}

async function startHttpServer(handler) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    activeServers.push(server);
    const address = server.address();
    return {
        server,
        url: `http://127.0.0.1:${address.port}`,
    };
}

function makeUserDirectories(rootDir) {
    const dirs = {
        root: rootDir,
        backups: path.join(rootDir, 'backups'),
        characters: path.join(rootDir, 'characters'),
        avatars: path.join(rootDir, 'User Avatars'),
        backgrounds: path.join(rootDir, 'backgrounds'),
        thumbnails: path.join(rootDir, 'thumbnails'),
        thumbnailsBg: path.join(rootDir, 'thumbnails', 'bg'),
        thumbnailsAvatar: path.join(rootDir, 'thumbnails', 'avatar'),
        thumbnailsPersona: path.join(rootDir, 'thumbnails', 'persona'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

async function createNoisyPngBuffer(JimpClass, size = 64) {
    const image = new JimpClass({ width: size, height: size, color: 0x000000ff });
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            const r = (x * 37 + y * 17) & 0xff;
            const g = (x * 13 + y * 53) & 0xff;
            const b = (x * 29 + y * 41) & 0xff;
            const color = ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
            image.setPixelColor(color, x, y);
        }
    }
    return image.getBuffer('image/png');
}

function countMatching(entries, field, token) {
    return entries.filter((entry) => String(entry?.[field] ?? '').includes(token)).length;
}

describe('runtime config hot-reload and bundle mode latching', () => {
    const savedDataRoot = globalThis.DATA_ROOT;
    const savedForceJitless = process.env.LUKER_FORCE_JITLESS;

    afterEach(async () => {
        for (const method of CONSOLE_METHODS) {
            globalThis.console[method] = ORIGINAL_CONSOLE[method];
        }
        globalThis.DATA_ROOT = savedDataRoot;
        if (savedForceJitless === undefined) {
            delete process.env.LUKER_FORCE_JITLESS;
        } else {
            process.env.LUKER_FORCE_JITLESS = savedForceJitless;
        }

        while (activeServers.length > 0) {
            const server = activeServers.pop();
            await new Promise((resolve) => server.close(resolve));
        }

        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            fs.rmSync(dir, { recursive: true, force: true });
        }

        jest.resetModules();
    });

    test('logging.minLogLevel reloads bidirectionally across diagnostics and log-capture (production order)', async () => {
        const configPath = await createTempConfig({ logging: { minLogLevel: 0 } });
        const spies = Object.fromEntries(CONSOLE_METHODS.map((method) => [method, jest.fn()]));
        for (const method of CONSOLE_METHODS) {
            globalThis.console[method] = spies[method];
        }

        jest.resetModules();
        const configMod = await import('../src/util/config.js');
        const diagnosticsMod = await import('../src/server/diagnostics.js');
        const logCaptureMod = await import('../src/log-capture.js');

        configMod.setConfigFilePath(configPath);
        configMod.reloadConfigCache();

        // Real startup order: server-main.js (diagnostics -> logCapture) then lifecycle.js (setupLogLevel -> logCapture).
        diagnosticsMod.installConsoleCapture();
        logCaptureMod.installLogCapture();
        configMod.setupLogLevel();
        logCaptureMod.installLogCapture();
        logCaptureMod.clearCapturedLogs();

        console.debug('dbg-open');
        console.info('info-open');
        console.warn('warn-open');
        console.error('err-open');

        expect(spies.debug).toHaveBeenCalledTimes(1);
        expect(spies.info).toHaveBeenCalledTimes(1);
        expect(spies.warn).toHaveBeenCalledTimes(1);
        expect(spies.error).toHaveBeenCalledTimes(1);
        expect(countMatching(logCaptureMod.getCapturedLogsForExport(), 'message', 'warn-open')).toBe(1);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'warn-open')).toBe(1);

        // Raise level to ERROR (3): debug, info, warn must be suppressed everywhere.
        writeConfig(configPath, { logging: { minLogLevel: 3 } });
        configMod.reloadConfigCache();

        console.debug('dbg-muted');
        console.info('info-muted');
        console.warn('warn-muted');
        console.error('err-visible');

        expect(spies.debug).toHaveBeenCalledTimes(1);
        expect(spies.info).toHaveBeenCalledTimes(1);
        expect(spies.warn).toHaveBeenCalledTimes(1);
        expect(spies.error).toHaveBeenCalledTimes(2);
        expect(countMatching(logCaptureMod.getCapturedLogsForExport(), 'message', 'warn-muted')).toBe(0);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'warn-muted')).toBe(0);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'dbg-muted')).toBe(0);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'info-muted')).toBe(0);
        expect(countMatching(logCaptureMod.getCapturedLogsForExport(), 'message', 'err-visible')).toBe(1);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'err-visible')).toBe(1);

        // Lower level back to DEBUG (0): debug and warn resume with exactly-once delivery.
        writeConfig(configPath, { logging: { minLogLevel: 0 } });
        configMod.reloadConfigCache();

        console.debug('dbg-restored');
        console.warn('warn-restored');

        expect(spies.debug).toHaveBeenCalledTimes(2);
        expect(spies.warn).toHaveBeenCalledTimes(2);
        expect(countMatching(logCaptureMod.getCapturedLogsForExport(), 'message', 'warn-restored')).toBe(1);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'warn-restored')).toBe(1);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'dbg-restored')).toBe(1);
    });

    test('logging.minLogLevel guard stays outermost when setupLogLevel runs before installLogCapture', async () => {
        const configPath = await createTempConfig({ logging: { minLogLevel: 3 } });
        const spies = Object.fromEntries(CONSOLE_METHODS.map((method) => [method, jest.fn()]));
        for (const method of CONSOLE_METHODS) {
            globalThis.console[method] = spies[method];
        }

        jest.resetModules();
        const configMod = await import('../src/util/config.js');
        const diagnosticsMod = await import('../src/server/diagnostics.js');
        const logCaptureMod = await import('../src/log-capture.js');

        configMod.setConfigFilePath(configPath);
        configMod.reloadConfigCache();

        diagnosticsMod.installConsoleCapture();
        configMod.setupLogLevel();
        logCaptureMod.installLogCapture();
        logCaptureMod.clearCapturedLogs();

        console.warn('warn-blocked-early');
        expect(spies.warn).toHaveBeenCalledTimes(0);
        expect(countMatching(logCaptureMod.getCapturedLogsForExport(), 'message', 'warn-blocked-early')).toBe(0);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'warn-blocked-early')).toBe(0);

        writeConfig(configPath, { logging: { minLogLevel: 0 } });
        configMod.reloadConfigCache();

        console.warn('warn-open-later');
        expect(spies.warn).toHaveBeenCalledTimes(1);
        expect(countMatching(logCaptureMod.getCapturedLogsForExport(), 'message', 'warn-open-later')).toBe(1);
        expect(countMatching(logCaptureMod.getCapturedLogs({ limit: 100 }).entries, 'message', 'warn-open-later')).toBe(1);
    });

    test('webpack-serve latches performance.bundleFrontend false at creation and never returns 503 after reload', async () => {
        const configPath = await createTempConfig({ performance: { bundleFrontend: false } });
        const publicDir = makeTempDir('luker-latch-pub-');
        const rawHtml = '<!doctype html><html><body>unbundled-home</body></html>';
        fs.writeFileSync(path.join(publicDir, 'index.html'), rawHtml, 'utf8');

        jest.resetModules();
        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const { default: getWebpackServeMiddleware } = await import('../src/middleware/webpack-serve.js');
        const middleware = getWebpackServeMiddleware({
            publicDir,
            enableWatcher: false,
            prebuiltBundleDir: null,
        });

        const app = express();
        app.use(middleware);
        app.get('/', middleware.renderIndexHtml);
        const { url } = await startHttpServer(app);

        const beforeRes = await fetch(`${url}/`);
        expect(beforeRes.status).toBe(200);
        expect(await beforeRes.text()).toBe(rawHtml);

        writeConfig(configPath, { performance: { bundleFrontend: true } });
        utilMod.reloadConfigCache();

        const afterRes = await fetch(`${url}/`);
        expect(afterRes.status).toBe(200);
        expect(await afterRes.text()).toBe(rawHtml);

        middleware.dispose();
    });

    test('allowKeysExposure reloads live across SecretManager and secrets endpoints', async () => {
        const configPath = await createTempConfig({ allowKeysExposure: false });
        const userDirs = makeUserDirectories(makeTempDir('luker-secrets-user-'));

        jest.resetModules();
        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const managerMod = await import('../src/secrets/manager.js');
        const secretsEndpointMod = await import('../src/endpoints/secrets.js');

        const manager = new managerMod.SecretManager(userDirs);
        manager.writeSecret(managerMod.SECRET_KEYS.OPENAI, 'sk-test-secret-123456', 'primary');

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { directories: userDirs };
            next();
        });
        app.use('/api/secrets', secretsEndpointMod.router);

        expect(managerMod.isKeysExposureAllowed()).toBe(false);
        expect(manager.getMaskedValue('sk-test-secret-123456', managerMod.SECRET_KEYS.OPENAI)).not.toBe('sk-test-secret-123456');
        expect((await request(app).post('/api/secrets/view')).status).toBe(403);
        expect((await request(app).post('/api/secrets/find').send({ key: managerMod.SECRET_KEYS.OPENAI })).status).toBe(403);
        expect((await request(app).post('/api/secrets/settings')).body).toEqual({ allowKeysExposure: false });

        writeConfig(configPath, { allowKeysExposure: true });
        utilMod.reloadConfigCache();

        expect(managerMod.isKeysExposureAllowed()).toBe(true);
        expect(manager.getMaskedValue('sk-test-secret-123456', managerMod.SECRET_KEYS.OPENAI)).toBe('sk-test-secret-123456');
        expect((await request(app).post('/api/secrets/view')).status).toBe(200);
        expect((await request(app).post('/api/secrets/find').send({ key: managerMod.SECRET_KEYS.OPENAI })).body).toEqual({
            value: 'sk-test-secret-123456',
        });
        expect((await request(app).post('/api/secrets/settings')).body).toEqual({ allowKeysExposure: true });

        writeConfig(configPath, { allowKeysExposure: false });
        utilMod.reloadConfigCache();

        expect(managerMod.isKeysExposureAllowed()).toBe(false);
        expect((await request(app).post('/api/secrets/view')).status).toBe(403);
        expect((await request(app).post('/api/secrets/settings')).body).toEqual({ allowKeysExposure: false });
    });

    test('prompt-converters reloads promptPlaceholder and gemini.thoughtSignatures live', async () => {
        const configPath = await createTempConfig({
            promptPlaceholder: 'Initial placeholder',
            gemini: { thoughtSignatures: true },
        });

        jest.resetModules();
        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const convertersMod = await import('../src/prompt-converters.js');
        const names = {
            charName: 'Char',
            userName: 'User',
            groupNames: [],
            startsWithGroupName: () => false,
        };

        const claudeInitial = convertersMod.convertClaudeMessages([], '', true, false, names);
        expect(claudeInitial.messages[0].content[0].text).toBe('Initial placeholder');

        const geminiInitial = convertersMod.convertGooglePrompt(
            [{ role: 'assistant', content: 'hi', signature: 'sig-abc' }],
            'gemini-2.5-pro',
            false,
            names,
        );
        expect(geminiInitial.contents[0].parts[0].thoughtSignature).toBe('sig-abc');

        writeConfig(configPath, {
            promptPlaceholder: 'Reloaded placeholder',
            gemini: { thoughtSignatures: false },
        });
        utilMod.reloadConfigCache();

        const claudeReloaded = convertersMod.convertClaudeMessages([], '', true, false, names);
        expect(claudeReloaded.messages[0].content[0].text).toBe('Reloaded placeholder');

        const geminiReloaded = convertersMod.convertGooglePrompt(
            [{ role: 'assistant', content: 'hi', signature: 'sig-xyz' }],
            'gemini-2.5-pro',
            false,
            names,
        );
        expect(geminiReloaded.contents[0].parts[0].thoughtSignature).toBeUndefined();
    });

    test('thumbnails reloads enabled, format, and quality live', async () => {
        // Use the pure-JS png/jpeg codecs under Jest VM modules where wasm fetch('file://') is unavailable.
        process.env.LUKER_FORCE_JITLESS = '1';
        const configPath = await createTempConfig({
            thumbnails: {
                enabled: true,
                format: 'jpg',
                quality: 20,
            },
        });
        const userDirs = makeUserDirectories(makeTempDir('luker-thumbs-user-'));

        jest.resetModules();
        const { Jimp } = await import('../src/jimp.js');
        const pngBuffer = await createNoisyPngBuffer(Jimp, 64);
        fs.writeFileSync(path.join(userDirs.characters, 'first.png'), pngBuffer);
        fs.writeFileSync(path.join(userDirs.characters, 'second.png'), pngBuffer);

        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const thumbnailsMod = await import('../src/endpoints/thumbnails.js');

        const lowJpg = await thumbnailsMod.generateThumbnail(userDirs, 'avatar', 'first.png', true);
        expect(lowJpg.path).toBeTruthy();
        const lowBytes = fs.readFileSync(lowJpg.path);
        expect(lowBytes[0]).toBe(0xff);
        expect(lowBytes[1]).toBe(0xd8);

        writeConfig(configPath, {
            thumbnails: {
                enabled: true,
                format: 'jpg',
                quality: 95,
            },
        });
        utilMod.reloadConfigCache();

        const highJpg = await thumbnailsMod.generateThumbnail(userDirs, 'avatar', 'first.png', true);
        const highBytes = fs.readFileSync(highJpg.path);
        expect(highBytes[0]).toBe(0xff);
        expect(highBytes[1]).toBe(0xd8);
        expect(highBytes.length).toBeGreaterThan(lowBytes.length);

        writeConfig(configPath, {
            thumbnails: {
                enabled: true,
                format: 'png',
                quality: 95,
            },
        });
        utilMod.reloadConfigCache();

        const pngThumb = await thumbnailsMod.generateThumbnail(userDirs, 'avatar', 'first.png', true);
        const pngThumbBytes = fs.readFileSync(pngThumb.path);
        expect([...pngThumbBytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

        writeConfig(configPath, {
            thumbnails: {
                enabled: false,
                format: 'png',
                quality: 95,
            },
        });
        utilMod.reloadConfigCache();

        const app = express();
        app.use((req, _res, next) => {
            req.user = { directories: userDirs };
            next();
        });
        app.use('/thumbnail', thumbnailsMod.router);

        const disabledRes = await request(app).get('/thumbnail?file=second.png&type=avatar');
        expect(disabledRes.status).toBe(200);
        expect(fs.existsSync(path.join(userDirs.thumbnailsAvatar, 'second.png'))).toBe(false);

        writeConfig(configPath, {
            thumbnails: {
                enabled: true,
                format: 'png',
                quality: 95,
            },
        });
        utilMod.reloadConfigCache();

        const enabledRes = await request(app).get('/thumbnail?file=second.png&type=avatar');
        expect(enabledRes.status).toBe(200);
        expect(fs.existsSync(path.join(userDirs.thumbnailsAvatar, 'second.png'))).toBe(true);
    });

    test('forwardedHeaders.requireTrustedProxy and trustedProxies reload live', async () => {
        const configPath = await createTempConfig({
            forwardedHeaders: {
                xRealIp: true,
                cfConnectingIp: false,
                xForwardedFor: true,
                requireTrustedProxy: true,
                trustedProxies: ['127.0.0.1'],
            },
        });

        jest.resetModules();
        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const { getRealOrForwardedIp } = await import('../src/express-common.js');
        const req = {
            socket: { remoteAddress: '127.0.0.1' },
            headers: { 'x-real-ip': '198.51.100.10' },
        };
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(getRealOrForwardedIp(req)).toBe('198.51.100.10');

            writeConfig(configPath, {
                forwardedHeaders: {
                    xRealIp: true,
                    cfConnectingIp: false,
                    xForwardedFor: true,
                    requireTrustedProxy: true,
                    trustedProxies: ['10.0.0.1'],
                },
            });
            utilMod.reloadConfigCache();
            expect(getRealOrForwardedIp(req)).toBeUndefined();

            writeConfig(configPath, {
                forwardedHeaders: {
                    xRealIp: true,
                    cfConnectingIp: false,
                    xForwardedFor: true,
                    requireTrustedProxy: false,
                    trustedProxies: ['10.0.0.1'],
                },
            });
            utilMod.reloadConfigCache();
            expect(getRealOrForwardedIp(req)).toBe('198.51.100.10');
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('tokenizers reloads enableDownloadableTokenizers live', async () => {
        const configPath = await createTempConfig({ enableDownloadableTokenizers: false });
        globalThis.DATA_ROOT = makeTempDir('luker-tok-data-');

        let requests = 0;
        const { url } = await startHttpServer((_req, res) => {
            requests += 1;
            res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
            res.end('tokenizer-bytes');
        });

        jest.resetModules();
        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const tokenizersMod = await import('../src/endpoints/tokenizers.js');
        const blockedUrl = `${url}/model-blocked.bin`;
        await expect(tokenizersMod.getPathToTokenizer(blockedUrl, undefined)).rejects.toThrow(/disabled/i);
        expect(requests).toBe(0);

        writeConfig(configPath, { enableDownloadableTokenizers: true });
        utilMod.reloadConfigCache();

        const allowedUrl = `${url}/model-allowed.bin`;
        const downloadedPath = await tokenizersMod.getPathToTokenizer(allowedUrl, undefined);
        expect(requests).toBe(1);
        expect(fs.readFileSync(downloadedPath, 'utf8')).toBe('tokenizer-bytes');
    });

    test('users-public POST /list reloads enableDiscreetLogin live', async () => {
        const configPath = await createTempConfig({ enableDiscreetLogin: false });
        const storageDir = makeTempDir('luker-users-storage-');
        globalThis.DATA_ROOT = makeTempDir('luker-users-data-');

        jest.resetModules();
        const { default: storageMod } = await import('node-persist');
        await storageMod.init({ dir: storageDir });
        await storageMod.setItem('user:alice', {
            handle: 'alice',
            name: 'Alice',
            created: 1,
            enabled: true,
            password: '',
        });

        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const usersPublicMod = await import('../src/endpoints/users-public.js');
        const app = express();
        app.use('/api/users', usersPublicMod.router);

        const initialRes = await request(app).post('/api/users/list');
        expect(initialRes.status).toBe(200);
        expect(Array.isArray(initialRes.body)).toBe(true);

        writeConfig(configPath, { enableDiscreetLogin: true });
        utilMod.reloadConfigCache();

        const discreetRes = await request(app).post('/api/users/list');
        expect(discreetRes.status).toBe(204);

        writeConfig(configPath, { enableDiscreetLogin: false });
        utilMod.reloadConfigCache();

        const restoredRes = await request(app).post('/api/users/list');
        expect(restoredRes.status).toBe(200);
        expect(Array.isArray(restoredRes.body)).toBe(true);
    });

    testWithResources('settings/service buildSettingsResponse reloads extension flags live', async (scope) => {
        const configPath = await createTempConfig({
            extensions: {
                enabled: true,
                autoUpdate: false,
            },
        });

        jest.resetModules();
        const utilMod = await import('../src/util.js');
        utilMod.setConfigFilePath(configPath);
        utilMod.reloadConfigCache();

        const { makeEndpointHarness } = await import('./storage/harness/endpoint-harness.js');
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const settingsServiceMod = await import('../src/settings/service.js');
        const owner = { handle: h.handle, directories: h.dirs };

        const first = await settingsServiceMod.buildSettingsResponse(owner, {
            includePresetContents: false,
            includeQuickReplyPresets: false,
            includeThemeContents: false,
        });
        expect(first.enable_extensions).toBe(true);
        expect(first.enable_extensions_auto_update).toBe(false);

        writeConfig(configPath, {
            extensions: {
                enabled: false,
                autoUpdate: true,
            },
        });
        utilMod.reloadConfigCache();

        const second = await settingsServiceMod.buildSettingsResponse(owner, {
            includePresetContents: false,
            includeQuickReplyPresets: false,
            includeThemeContents: false,
        });
        expect(second.enable_extensions).toBe(false);
        expect(second.enable_extensions_auto_update).toBe(true);
    });
});
