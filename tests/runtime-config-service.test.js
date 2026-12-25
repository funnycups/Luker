import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import { CommandLineParser } from '../src/command-line.js';
import { validateConfigSafety } from '../src/config-safety.js';
import { getConfigFilePath, getConfigValue, reloadConfigCache, setConfigFilePath } from '../src/util/config.js';
import {
    captureRuntimeConfigBootSnapshot,
    createRuntimeConfigService,
    getCliOverrides,
    persistStructuredConfigChanges,
    readStructuredConfigState,
    recordCliOverrides,
    rewriteStructuredConfigBlock,
} from '../src/runtime-config-service.js';
import { persistStorageBackendToConfig } from '../src/storage/config-persistence.js';

const COMMENTED_CONFIG = `# Top-level Luker header comment
dataRoot: ./data # unmanaged data root
listen: false
port: 8000

# SSL configuration (unmanaged)
ssl:
  enabled: false
  certPath: ./certs/cert.pem

# Unmanaged request overrides
requestOverrides:
  - model: gpt-4
    temperature: 0.2

# Security settings
whitelistMode: false
whitelist:
  - 127.0.0.1
  - '::1'
basicAuthMode: false
enableUserAccounts: false
basicAuthUser:
  username: admin
  password: disk-password

# Extensions and plugins
enableServerPlugins: false

# Performance placeholder intentionally null
performance: null
`;

describe('rewriteStructuredConfigBlock', () => {
    test('writes nested keys for missing and null parent sections while preserving all comments and unmanaged keys', () => {
        const updated = rewriteStructuredConfigBlock(COMMENTED_CONFIG, {
            'claude.enableSystemPromptCache': true,
            'claude.cachingAtDepth': 2,
            'performance.useDiskCache': false,
            'performance.requestCompression.enabled': true,
            'whitelistImportDomains': ['localhost', 'example.com'],
        });

        expect(updated).toContain('# Top-level Luker header comment');
        expect(updated).toContain('dataRoot: ./data # unmanaged data root');
        expect(updated).toContain('# SSL configuration (unmanaged)');
        expect(updated).toContain('# Unmanaged request overrides');
        expect(updated).toContain('# Security settings');
        expect(updated).toContain('# Extensions and plugins');
        expect(updated).toContain('# Performance placeholder intentionally null');

        const parsed = yaml.parse(updated);
        expect(parsed.dataRoot).toBe('./data');
        expect(parsed.ssl).toEqual({ enabled: false, certPath: './certs/cert.pem' });
        expect(parsed.requestOverrides).toEqual([{ model: 'gpt-4', temperature: 0.2 }]);
        expect(parsed.claude).toEqual({ enableSystemPromptCache: true, cachingAtDepth: 2 });
        expect(parsed.performance).toEqual({
            useDiskCache: false,
            requestCompression: { enabled: true },
        });
        expect(parsed.whitelistImportDomains).toEqual(['localhost', 'example.com']);
    });

    test('throws on unknown config keys, invalid YAML syntax, or non-map YAML root', () => {
        expect(() => rewriteStructuredConfigBlock(COMMENTED_CONFIG, { unknownKey: true })).toThrow(/unknownKey/);
        expect(() => rewriteStructuredConfigBlock('listen: [\n', { port: 8001 })).toThrow();
        expect(() => rewriteStructuredConfigBlock('- item-a\n- item-b\n', { port: 8001 })).toThrow(/mapping/i);
        expect(() => rewriteStructuredConfigBlock('just a scalar\n', { port: 8001 })).toThrow(/mapping/i);

        const fromEmpty = rewriteStructuredConfigBlock('', { port: 8002 });
        expect(yaml.parse(fromEmpty)).toEqual({ port: 8002 });
        const fromNull = rewriteStructuredConfigBlock('null\n', { port: 8003 });
        expect(yaml.parse(fromNull)).toEqual({ port: 8003 });
    });
});

describe('runtime config service state, safety, overrides, and boot snapshot', () => {
    let tmpDir;
    let configPath;
    let previousConfigPath;
    const touchedEnvKeys = [
        'LUKER_BASICAUTHUSER_PASSWORD',
        'LUKER_PORT',
        'LUKER_ENABLE_SERVER_PLUGINS',
        'LUKER_WHITELISTIMPORTDOMAINS',
    ];
    /** @type {Record<string, string | undefined>} */
    let savedEnv;

    beforeEach(() => {
        previousConfigPath = getConfigFilePath();
        savedEnv = {};
        for (const key of touchedEnvKeys) {
            savedEnv[key] = process.env[key];
            delete process.env[key];
        }

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-runtime-cfg-'));
        configPath = path.join(tmpDir, 'config.yaml');
        fs.writeFileSync(configPath, COMMENTED_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
        recordCliOverrides({});
    });

    afterEach(() => {
        recordCliOverrides({});
        for (const key of touchedEnvKeys) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        if (previousConfigPath) {
            setConfigFilePath(previousConfigPath);
        }
        if (tmpDir && fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('rejects unsafe listen configuration without modifying config.yaml', async () => {
        captureRuntimeConfigBootSnapshot(configPath);
        const beforeContent = await fsPromises.readFile(configPath, 'utf8');

        const result = await persistStructuredConfigChanges({
            configPath,
            changes: { listen: true },
            safetyCheck: validateConfigSafety,
        });

        expect(result.ok).toBe(false);
        expect(result.status).toBe(400);
        expect(result.codes).toContain('CONFIG_UNSAFE_NO_AUTH');
        expect(await fsPromises.readFile(configPath, 'utf8')).toBe(beforeContent);
    });

    test('rejects disabling both IPv4 and IPv6 without modifying config.yaml', async () => {
        captureRuntimeConfigBootSnapshot(configPath);
        const beforeContent = await fsPromises.readFile(configPath, 'utf8');

        const result = await persistStructuredConfigChanges({
            configPath,
            changes: {
                'protocol.ipv4': false,
                'protocol.ipv6': false,
            },
            safetyCheck: validateConfigSafety,
        });

        expect(result.ok).toBe(false);
        expect(result.status).toBe(400);
        expect(result.codes).toContain('CONFIG_UNSAFE_NO_PROTOCOL');
        expect(await fsPromises.readFile(configPath, 'utf8')).toBe(beforeContent);
    });

    test('rejects cross-field rule failures without modifying config.yaml', async () => {
        captureRuntimeConfigBootSnapshot(configPath);
        const beforeContent = await fsPromises.readFile(configPath, 'utf8');

        const result = await persistStructuredConfigChanges({
            configPath,
            changes: {
                'requestProxy.enabled': true,
                'requestProxy.url': '',
            },
        });

        expect(result.ok).toBe(false);
        expect(result.status).toBe(400);
        expect(result.fieldErrors?.['requestProxy.url']).toBeDefined();
        expect(await fsPromises.readFile(configPath, 'utf8')).toBe(beforeContent);
    });

    test('tracks pendingRestart when a restart key changes and clears it when reverted', async () => {
        captureRuntimeConfigBootSnapshot(configPath);

        const initial = await readStructuredConfigState(configPath);
        expect(initial.pendingRestart).toEqual([]);
        expect(initial.safetyContext).toEqual({ securityOverride: false });

        const saveOn = await persistStructuredConfigChanges({
            configPath,
            changes: { enableServerPlugins: true },
        });
        expect(saveOn.ok).toBe(true);
        expect(saveOn.appliedKeys).toEqual(['enableServerPlugins']);
        expect(saveOn.restartRequired).toBe(true);
        expect(saveOn.restartKeys).toEqual(['enableServerPlugins']);
        expect(saveOn.overriddenKeys).toEqual([]);
        expect(saveOn.state.pendingRestart).toEqual([
            {
                key: 'enableServerPlugins',
                runningValue: false,
                pendingValue: true,
            },
        ]);

        const saveOff = await persistStructuredConfigChanges({
            configPath,
            changes: { enableServerPlugins: false },
        });
        expect(saveOff.ok).toBe(true);
        expect(saveOff.restartRequired).toBe(false);
        expect(saveOff.restartKeys).toEqual([]);
        expect(saveOff.state.pendingRestart).toEqual([]);
    });

    test('treats list order changes as pendingRestart differences', async () => {
        captureRuntimeConfigBootSnapshot(configPath);

        const reordered = await persistStructuredConfigChanges({
            configPath,
            changes: { whitelist: ['::1', '127.0.0.1'] },
        });
        expect(reordered.ok).toBe(true);
        expect(reordered.restartRequired).toBe(true);
        expect(reordered.state.pendingRestart).toEqual([
            {
                key: 'whitelist',
                runningValue: ['127.0.0.1', '::1'],
                pendingValue: ['::1', '127.0.0.1'],
            },
        ]);

        const restored = await persistStructuredConfigChanges({
            configPath,
            changes: { whitelist: ['127.0.0.1', '::1'] },
        });
        expect(restored.ok).toBe(true);
        expect(restored.state.pendingRestart).toEqual([]);
    });

    test('redacts sensitive env and CLI overrides and never writes them to disk when saving siblings', async () => {
        process.env.LUKER_BASICAUTHUSER_PASSWORD = 'top-secret-env';
        recordCliOverrides({
            'requestProxy.url': {
                flag: '--requestProxyUrl',
                value: 'socks5://user:top-secret-cli@proxy.local:1080',
            },
        });
        captureRuntimeConfigBootSnapshot(configPath);

        const state = await readStructuredConfigState(configPath);
        expect(state.envOverrides['basicAuthUser.password']).toEqual({
            envKey: 'LUKER_BASICAUTHUSER_PASSWORD',
            redacted: true,
        });
        expect(state.cliOverrides['requestProxy.url']).toEqual({
            flag: '--requestProxyUrl',
            redacted: true,
        });
        expect('basicAuthUser.password' in state.effectiveValues).toBe(false);
        expect('requestProxy.url' in state.effectiveValues).toBe(false);

        const serialized = JSON.stringify(state);
        expect(serialized).not.toContain('top-secret-env');
        expect(serialized).not.toContain('top-secret-cli');

        const saveSibling = await persistStructuredConfigChanges({
            configPath,
            changes: { 'basicAuthUser.username': 'operator' },
        });
        expect(saveSibling.ok).toBe(true);
        expect(saveSibling.restartRequired).toBe(false);
        expect(saveSibling.overriddenKeys).toEqual([]);

        const diskContent = await fsPromises.readFile(configPath, 'utf8');
        expect(diskContent).not.toContain('top-secret-env');
        expect(diskContent).not.toContain('top-secret-cli');
        expect(yaml.parse(diskContent).basicAuthUser).toEqual({
            username: 'operator',
            password: 'disk-password',
        });
    });

    test('redacts sensitive keys inside pendingRestart when no external override is active', async () => {
        captureRuntimeConfigBootSnapshot(configPath);

        const saved = await persistStructuredConfigChanges({
            configPath,
            changes: { 'requestProxy.url': 'http://user:new-secret-url@proxy.internal:8080' },
        });
        expect(saved.ok).toBe(true);
        expect(saved.restartRequired).toBe(true);
        expect(saved.restartKeys).toEqual(['requestProxy.url']);
        expect(saved.state.pendingRestart).toEqual([
            {
                key: 'requestProxy.url',
                redacted: true,
            },
        ]);
        expect(JSON.stringify(saved.state.pendingRestart)).not.toContain('new-secret-url');
    });

    test('classifies externally overridden restart keys into overriddenKeys instead of restartKeys', async () => {
        process.env.LUKER_PORT = '9090';
        recordCliOverrides({
            enableServerPlugins: undefined,
        });
        captureRuntimeConfigBootSnapshot(configPath);

        const savedEnvOverride = await persistStructuredConfigChanges({
            configPath,
            changes: { port: 8123 },
        });
        expect(savedEnvOverride.ok).toBe(true);
        expect(savedEnvOverride.restartRequired).toBe(false);
        expect(savedEnvOverride.restartKeys).toEqual([]);
        expect(savedEnvOverride.overriddenKeys).toEqual(['port']);
        expect(savedEnvOverride.state.pendingRestart).toEqual([]);
        expect(savedEnvOverride.state.envOverrides.port).toEqual({
            envKey: 'LUKER_PORT',
            value: 9090,
        });
        expect(savedEnvOverride.state.effectiveValues.port).toBe(9090);
        expect(savedEnvOverride.state.values.port).toBe(8123);

        delete process.env.LUKER_PORT;
        recordCliOverrides({
            port: { flag: '--port', value: 9444 },
        });

        const savedCliOverride = await persistStructuredConfigChanges({
            configPath,
            changes: { port: 8234 },
        });
        expect(savedCliOverride.ok).toBe(true);
        expect(savedCliOverride.restartRequired).toBe(false);
        expect(savedCliOverride.restartKeys).toEqual([]);
        expect(savedCliOverride.overriddenKeys).toEqual(['port']);
        expect(savedCliOverride.state.pendingRestart).toEqual([]);
        expect(savedCliOverride.state.cliOverrides.port).toEqual({
            flag: '--port',
            value: 9444,
        });
        expect(savedCliOverride.state.effectiveValues.port).toBe(9444);
    });

    test('does not put live keys into pendingRestart', async () => {
        captureRuntimeConfigBootSnapshot(configPath);

        const saved = await persistStructuredConfigChanges({
            configPath,
            changes: { enableDownloadableTokenizers: false },
        });
        expect(saved.ok).toBe(true);
        expect(saved.restartRequired).toBe(false);
        expect(saved.restartKeys).toEqual([]);
        expect(saved.overriddenKeys).toEqual([]);
        expect(saved.state.pendingRestart).toEqual([]);
    });

    test('lazily initializes boot snapshot on first read or write if not explicitly captured', async () => {
        const firstRead = await readStructuredConfigState(configPath);
        expect(firstRead.pendingRestart).toEqual([]);

        const afterWrite = await persistStructuredConfigChanges({
            configPath,
            changes: { enableServerPlugins: true },
        });
        expect(afterWrite.ok).toBe(true);
        expect(afterWrite.restartRequired).toBe(true);
        expect(afterWrite.state.pendingRestart).toEqual([
            {
                key: 'enableServerPlugins',
                runningValue: false,
                pendingValue: true,
            },
        ]);

        // Also verify lazy capture directly on persistStructuredConfigChanges before any read
        const freshService = createRuntimeConfigService();
        const directPersist = await freshService.persistStructuredConfigChanges({
            configPath,
            changes: { enableServerPlugins: false },
        });
        expect(directPersist.ok).toBe(true);
        expect(directPersist.restartRequired).toBe(true);
        expect(directPersist.state.pendingRestart).toEqual([
            {
                key: 'enableServerPlugins',
                runningValue: true,
                pendingValue: false,
            },
        ]);
    });

    test('rejects unknown keys, empty changes, non-object changes, and invalid field values with status 400', async () => {
        captureRuntimeConfigBootSnapshot(configPath);

        for (const badChanges of [null, undefined, [], 'port=8001', {}]) {
            const res = await persistStructuredConfigChanges({
                configPath,
                changes: /** @type {any} */ (badChanges),
            });
            expect(res.ok).toBe(false);
            expect(res.status).toBe(400);
        }

        const unknownRes = await persistStructuredConfigChanges({
            configPath,
            changes: { doesNotExist: true },
        });
        expect(unknownRes.ok).toBe(false);
        expect(unknownRes.status).toBe(400);
        expect(unknownRes.fieldErrors?.doesNotExist).toBeDefined();

        const invalidRes = await persistStructuredConfigChanges({
            configPath,
            changes: { port: 70000 },
        });
        expect(invalidRes.ok).toBe(false);
        expect(invalidRes.status).toBe(400);
        expect(invalidRes.fieldErrors?.port).toBeDefined();
    });

    test('serializes concurrent writes without losing updates', async () => {
        captureRuntimeConfigBootSnapshot(configPath);

        const [resA, resB] = await Promise.all([
            persistStructuredConfigChanges({
                configPath,
                changes: { 'claude.enableSystemPromptCache': true },
            }),
            persistStructuredConfigChanges({
                configPath,
                changes: { 'openai.randomizeUserId': true },
            }),
        ]);

        expect(resA.ok).toBe(true);
        expect(resB.ok).toBe(true);
        const parsed = yaml.parse(await fsPromises.readFile(configPath, 'utf8'));
        expect(parsed.claude.enableSystemPromptCache).toBe(true);
        expect(parsed.openai.randomizeUserId).toBe(true);
    });

    test('CommandLineParser.parse records explicit managed CLI overrides and captures boot snapshot', async () => {
        const parser = new CommandLineParser();
        parser.parse([
            'node',
            'server.js',
            `--configPath=${configPath}`,
            `--dataRoot=${path.join(tmpDir, 'data')}`,
            '--port=9123',
            '--requestProxyUrl=socks5://cliuser:cli-hidden-secret@127.0.0.1:1080',
            '--autorun=false',
            '--enableIPv4=auto',
        ]);

        const rawOverrides = getCliOverrides();
        expect(rawOverrides.port).toEqual({ flag: '--port', value: 9123 });
        expect(rawOverrides['browserLaunch.enabled']).toEqual({ flag: '--autorun', value: false });
        expect(rawOverrides['protocol.ipv4']).toEqual({ flag: '--enableIPv4', value: 'auto' });
        expect(rawOverrides['requestProxy.url']).toEqual({
            flag: '--requestProxyUrl',
            value: 'socks5://cliuser:cli-hidden-secret@127.0.0.1:1080',
        });

        const state = await readStructuredConfigState(configPath);
        expect(state.cliOverrides['requestProxy.url']).toEqual({
            flag: '--requestProxyUrl',
            redacted: true,
        });
        expect(JSON.stringify(state)).not.toContain('cli-hidden-secret');
    });

    test('refuses to persist changes into a non-map YAML root and leaves the file intact', async () => {
        const sequenceContent = '- alpha\n- beta\n';
        await fsPromises.writeFile(configPath, sequenceContent, 'utf8');
        captureRuntimeConfigBootSnapshot(configPath);

        const result = await persistStructuredConfigChanges({
            configPath,
            changes: { port: 8001 },
        });
        expect(result.ok).toBe(false);
        expect(await fsPromises.readFile(configPath, 'utf8')).toBe(sequenceContent);
    });

    test('falls back to the field default when an array env override is literal "null"', async () => {
        process.env.LUKER_WHITELISTIMPORTDOMAINS = 'null';
        captureRuntimeConfigBootSnapshot(configPath);

        const state = await readStructuredConfigState(configPath);
        const expectedDefault = ['cdn.discordapp.com', 'files.catbox.moe', 'raw.githubusercontent.com'];
        expect(state.envOverrides.whitelistImportDomains).toEqual({
            envKey: 'LUKER_WHITELISTIMPORTDOMAINS',
            value: expectedDefault,
        });
        expect(state.effectiveValues.whitelistImportDomains).toEqual(expectedDefault);
    });

    test('does not reload the active config cache when persisting to a different configPath', async () => {
        const secondaryPath = path.join(tmpDir, 'secondary-config.yaml');
        await fsPromises.writeFile(secondaryPath, COMMENTED_CONFIG, 'utf8');
        captureRuntimeConfigBootSnapshot(secondaryPath);

        // Cache active configPath with enableDownloadableTokenizers=true (schema default),
        // then mutate active configPath on disk without reloading.
        expect(getConfigValue('enableDownloadableTokenizers', true, 'boolean')).toBe(true);
        await fsPromises.writeFile(
            configPath,
            `${COMMENTED_CONFIG}\nenableDownloadableTokenizers: false\n`,
            'utf8',
        );

        const res = await persistStructuredConfigChanges({
            configPath: secondaryPath,
            changes: { enableDownloadableTokenizers: false },
        });
        expect(res.ok).toBe(true);
        expect(yaml.parse(await fsPromises.readFile(secondaryPath, 'utf8')).enableDownloadableTokenizers).toBe(false);
        // Active config cache must remain stale (true) because secondaryPath !== active configPath.
        expect(getConfigValue('enableDownloadableTokenizers', true, 'boolean')).toBe(true);
    });

    test('round-trips numeric 0 byteSizeOrZero to 100mb and back to string 0 without phantom pendingRestart', async () => {
        await fsPromises.writeFile(
            configPath,
            'listen: false\nperformance:\n  memoryCacheCapacity: 0\n',
            'utf8',
        );
        reloadConfigCache();
        captureRuntimeConfigBootSnapshot(configPath);

        const initial = await readStructuredConfigState(configPath);
        expect(initial.values['performance.memoryCacheCapacity']).toBe('0');
        expect(initial.pendingRestart).toEqual([]);

        const changed = await persistStructuredConfigChanges({
            configPath,
            changes: { 'performance.memoryCacheCapacity': '100mb' },
        });
        expect(changed.ok).toBe(true);
        expect(changed.restartRequired).toBe(true);
        expect(changed.restartKeys).toEqual(['performance.memoryCacheCapacity']);
        expect(changed.state.pendingRestart).toEqual([
            {
                key: 'performance.memoryCacheCapacity',
                runningValue: '0',
                pendingValue: '100mb',
            },
        ]);

        const reverted = await persistStructuredConfigChanges({
            configPath,
            changes: { 'performance.memoryCacheCapacity': '0' },
        });
        expect(reverted.ok).toBe(true);
        expect(reverted.restartRequired).toBe(false);
        expect(reverted.restartKeys).toEqual([]);
        expect(reverted.state.values['performance.memoryCacheCapacity']).toBe('0');
        expect(reverted.state.pendingRestart).toEqual([]);

        // Saving numeric 0 against string '0' boot/current value also produces no pendingRestart.
        const savedNumeric = await persistStructuredConfigChanges({
            configPath,
            changes: { 'performance.memoryCacheCapacity': 0 },
        });
        expect(savedNumeric.ok).toBe(true);
        expect(savedNumeric.restartRequired).toBe(false);
        expect(savedNumeric.state.values['performance.memoryCacheCapacity']).toBe('0');
        expect(savedNumeric.state.pendingRestart).toEqual([]);
    });

    test('rejects non-object YAML roots, preserves cache on bad reload, validates array env JSON, and tracks unmanaged restart diffs', async () => {
        const { validateConfigSafety } = await import('../src/config-safety.js');
        expect(validateConfigSafety([]).codes).toEqual(['CONFIG_UNSAFE_INVALID_ROOT']);
        expect(validateConfigSafety(null).codes).toEqual(['CONFIG_UNSAFE_INVALID_ROOT']);
        expect(validateConfigSafety('scalar').codes).toEqual(['CONFIG_UNSAFE_INVALID_ROOT']);

        await fsPromises.writeFile(configPath, 'listen: false\npromptPlaceholder: "live-ok"\n', 'utf8');
        reloadConfigCache();
        expect(getConfigValue('promptPlaceholder', '')).toBe('live-ok');

        await fsPromises.writeFile(configPath, '- not-a-mapping\n', 'utf8');
        expect(() => reloadConfigCache()).toThrow(/mapping object/i);
        expect(getConfigValue('promptPlaceholder', '')).toBe('live-ok');

        await fsPromises.writeFile(configPath, 'listen: false\ncustomFlag: alpha\n', 'utf8');
        reloadConfigCache();
        captureRuntimeConfigBootSnapshot(configPath);
        await fsPromises.writeFile(configPath, 'listen: false\ncustomFlag: beta\n', 'utf8');
        const state = await readStructuredConfigState(configPath);
        expect(state.pendingRestart).toContainEqual({ key: 'customFlag', redacted: true });

        const savedEnv = process.env.LUKER_WHITELISTIMPORTDOMAINS;
        process.env.LUKER_WHITELISTIMPORTDOMAINS = '123';
        try {
            const envState = await readStructuredConfigState(configPath);
            expect(Array.isArray(envState.effectiveValues.whitelistImportDomains)).toBe(true);
        } finally {
            if (savedEnv === undefined) delete process.env.LUKER_WHITELISTIMPORTDOMAINS;
            else process.env.LUKER_WHITELISTIMPORTDOMAINS = savedEnv;
        }
    });

    test('excludes live unmanaged prefixes (backups.*, requestOverrides) from pendingRestart and refreshes storage.* baseline after online storage switch', async () => {
        await fsPromises.writeFile(
            configPath,
            [
                'listen: false',
                'storage:',
                '  mode: fs',
                'backups:',
                '  common:',
                '    numberOfBackups: 50',
                'requestOverrides:',
                '  - model: gpt-4',
                '    temperature: 0.2',
                '',
            ].join('\n'),
            'utf8',
        );
        reloadConfigCache();
        captureRuntimeConfigBootSnapshot(configPath);

        // Live-read backups.* and requestOverrides edits must never appear in pendingRestart.
        await fsPromises.writeFile(
            configPath,
            [
                'listen: false',
                'storage:',
                '  mode: fs',
                'backups:',
                '  common:',
                '    numberOfBackups: 120',
                '  chat:',
                '    enabled: false',
                'requestOverrides:',
                '  - model: gpt-4o',
                '    temperature: 0.7',
                '',
            ].join('\n'),
            'utf8',
        );
        reloadConfigCache();
        expect((await readStructuredConfigState(configPath)).pendingRestart).toEqual([]);

        // Online storage backend switch refreshes storage.* boot baseline without dirty pendingRestart.
        const persistRes = await persistStorageBackendToConfig({
            configPath,
            safetyCheck: validateConfigSafety,
            targetMode: 'sqlite',
        });
        expect(persistRes).toEqual({ ok: true });
        expect((await readStructuredConfigState(configPath)).pendingRestart).toEqual([]);

        // Manual raw edit of storage.mode without online switch still flags pendingRestart.
        const rawAfter = await fsPromises.readFile(configPath, 'utf8');
        await fsPromises.writeFile(configPath, rawAfter.replace('mode: sqlite', 'mode: fs'), 'utf8');
        reloadConfigCache();
        expect((await readStructuredConfigState(configPath)).pendingRestart).toContainEqual({
            key: 'storage.mode',
            redacted: true,
        });
    });
});
