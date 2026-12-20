import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';
import { ensureRun, trackScope } from './harness/jest-run.js';
import { reloadConfigCache, setConfigFilePath } from '../src/util.js';
import { withConfigWriteLock } from '../src/config-write-queue.js';
import { validateConfigSafety } from '../src/config-safety.js';
import { persistBackupConfig } from '../src/backup-config.js';
import { persistApprovedImportHost } from '../src/import-whitelist.js';
import { persistStorageBackendToConfig } from '../src/storage/config-persistence.js';

const SAMPLE_CONFIG = `# Top-level comment
dataRoot: ./data
listen: false
whitelistMode: true

# Storage section
storage:
  mode: fs # keep storage comment

# Backup section
backups:
  allowFullDataBackup: true
  common:
    numberOfBackups: 50 # keep backup comment
  chat:
    enabled: true
    checkIntegrity: true
    maxTotalBackups: -1
    throttleInterval: 10000

# Allowed import hosts
whitelistImportDomains:
  - files.catbox.moe # keep whitelist comment
`;

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe('withConfigWriteLock', () => {
    test('executes concurrent tasks strictly in FIFO order without interleaving', async () => {
        const events = [];
        const gate = createDeferred();

        const first = withConfigWriteLock(async () => {
            events.push('first:start');
            await gate.promise;
            events.push('first:end');
            return 'one';
        });

        const second = withConfigWriteLock(async () => {
            events.push('second:start');
            await Promise.resolve();
            events.push('second:end');
            return 'two';
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(events).toEqual(['first:start']);

        gate.resolve();
        const results = await Promise.all([first, second]);

        expect(results).toEqual(['one', 'two']);
        expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    });

    test('continues executing queued tasks after a rejection', async () => {
        const boom = new Error('write failed');
        const first = withConfigWriteLock(async () => {
            throw boom;
        });
        const second = withConfigWriteLock(async () => 'recovered');

        await expect(first).rejects.toThrow('write failed');
        await expect(second).resolves.toBe('recovered');
    });
});

describe('concurrent config writers preserve edits and comments', () => {
    let tmpDir;
    let configPath;
    const envKeys = [
        'LUKER_WHITELISTIMPORTDOMAINS',
        'LUKER_WHITELIST_IMPORT_DOMAINS',
        'SILLYTAVERN_WHITELISTIMPORTDOMAINS',
        'SILLYTAVERN_WHITELIST_IMPORT_DOMAINS',
    ];
    let savedEnv;

    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'config-write-queue' }));
        tmpDir = (await scope.directory('luker-config-write-queue')).path;
        configPath = path.join(tmpDir, 'config.yaml');
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        setConfigFilePath(configPath);
        reloadConfigCache();
    });

    beforeEach(async () => {
        savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
        for (const k of envKeys) delete process.env[k];
        await fsPromises.writeFile(configPath, SAMPLE_CONFIG, 'utf8');
        reloadConfigCache();
    });

    afterEach(() => {
        for (const k of envKeys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        reloadConfigCache();
    });

    test('concurrent persistBackupConfig and persistApprovedImportHost preserve both edits and comments', async () => {
        const [backupResult, whitelistResult] = await Promise.all([
            persistBackupConfig({
                configPath,
                safetyCheck: validateConfigSafety,
                config: {
                    allowFullDataBackup: false,
                    common: { numberOfBackups: 12 },
                    chat: {
                        enabled: false,
                        checkIntegrity: false,
                        maxTotalBackups: 25,
                        throttleInterval: 2500,
                    },
                },
            }),
            persistApprovedImportHost({
                configPath,
                safetyCheck: validateConfigSafety,
                host: 'cdn.example.org',
            }),
        ]);

        expect(backupResult).toEqual({ ok: true });
        expect(whitelistResult.ok).toBe(true);
        expect(whitelistResult.host).toBe('cdn.example.org');

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).toContain('# Top-level comment');
        expect(onDisk).toContain('# Backup section');
        expect(onDisk).toContain('# keep backup comment');
        expect(onDisk).toContain('# Allowed import hosts');
        expect(onDisk).toContain('# keep whitelist comment');

        const parsed = yaml.parse(onDisk);
        expect(parsed.backups).toEqual({
            allowFullDataBackup: false,
            common: { numberOfBackups: 12 },
            chat: {
                enabled: false,
                checkIntegrity: false,
                maxTotalBackups: 25,
                throttleInterval: 2500,
            },
        });
        expect(parsed.whitelistImportDomains).toEqual(['files.catbox.moe', 'cdn.example.org']);
    });

    test('concurrent backup, whitelist, and storage writes all survive in config.yaml', async () => {
        const [backupResult, whitelistResult, storageResult] = await Promise.all([
            persistBackupConfig({
                configPath,
                safetyCheck: validateConfigSafety,
                config: {
                    allowFullDataBackup: false,
                    common: { numberOfBackups: 9 },
                    chat: {
                        enabled: true,
                        checkIntegrity: false,
                        maxTotalBackups: 15,
                        throttleInterval: 4000,
                    },
                },
            }),
            persistApprovedImportHost({
                configPath,
                safetyCheck: validateConfigSafety,
                host: 'assets.example.net',
            }),
            persistStorageBackendToConfig({
                configPath,
                safetyCheck: validateConfigSafety,
                targetMode: 'sqlite',
            }),
        ]);

        expect(backupResult).toEqual({ ok: true });
        expect(whitelistResult.ok).toBe(true);
        expect(storageResult).toEqual({ ok: true });

        const onDisk = await fsPromises.readFile(configPath, 'utf8');
        expect(onDisk).toContain('# keep storage comment');
        expect(onDisk).toContain('# keep backup comment');
        expect(onDisk).toContain('# keep whitelist comment');

        const parsed = yaml.parse(onDisk);
        expect(parsed.backups.common.numberOfBackups).toBe(9);
        expect(parsed.whitelistImportDomains).toEqual(['files.catbox.moe', 'assets.example.net']);
        expect(parsed.storage.mode).toBe('sqlite');
    });
});

describe('validateConfigSafety', () => {
    test('rejects listen enabled when all auth layers and securityOverride are false', () => {
        const result = validateConfigSafety({
            listen: true,
            whitelistMode: false,
            basicAuthMode: false,
            enableUserAccounts: false,
            securityOverride: false,
        });
        expect(result.codes).toContain('CONFIG_UNSAFE_NO_AUTH');
        expect(result.errors.length).toBeGreaterThan(0);
    });

    test.each([
        ['securityOverride', { securityOverride: true }],
        ['whitelistMode', { whitelistMode: true }],
        ['basicAuthMode', { basicAuthMode: true }],
        ['enableUserAccounts', { enableUserAccounts: true }],
    ])('allows listen enabled when %s is true', (_label, override) => {
        const result = validateConfigSafety({
            listen: true,
            whitelistMode: false,
            basicAuthMode: false,
            enableUserAccounts: false,
            securityOverride: false,
            ...override,
        });
        expect(result).toEqual({ codes: [], errors: [] });
    });

    test('rejects config when both protocol.ipv4 and protocol.ipv6 are false', () => {
        const result = validateConfigSafety({
            protocol: { ipv4: false, ipv6: false },
        });
        expect(result.codes).toContain('CONFIG_UNSAFE_NO_PROTOCOL');
        expect(result.errors.length).toBeGreaterThan(0);
    });
});
