import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { addMissingConfigValues } from '../src/config-init.js';

const oldEnvKey = 'SILLYTAVERN_DISABLETHUMBNAILS';
const newEnvKey = 'SILLYTAVERN_THUMBNAILS_ENABLED';
const oldFilterEnvKey = 'SILLYTAVERN_PRIVATEADDRESSWHITELIST_ENABLED';
const newFilterEnvKey = 'SILLYTAVERN_PRIVATEADDRESSWHITELIST_MODE';

describe('addMissingConfigValues', () => {
    let tempDirectory;
    let configPath;

    beforeEach(() => {
        tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sillytavern-config-'));
        configPath = path.join(tempDirectory, 'config.yaml');
        fs.writeFileSync(configPath, '{}\n');
        delete process.env[oldEnvKey];
        delete process.env[newEnvKey];
        delete process.env[oldFilterEnvKey];
        delete process.env[newFilterEnvKey];
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        delete process.env[oldEnvKey];
        delete process.env[newEnvKey];
        delete process.env[oldFilterEnvKey];
        delete process.env[newFilterEnvKey];
        fs.rmSync(tempDirectory, { recursive: true, force: true });
        jest.restoreAllMocks();
    });

    test.each([
        ['false', 'true'],
        ['true', 'false'],
    ])('migrates the boolean environment value %s to %s', (oldValue, newValue) => {
        process.env[oldEnvKey] = oldValue;

        addMissingConfigValues(configPath);

        expect(process.env[newEnvKey]).toBe(newValue);
        expect(process.env[oldEnvKey]).toBeUndefined();
    });

    test('moves luker.generationAckGraceMs to the top-level key', () => {
        fs.writeFileSync(configPath, 'luker:\n  generationAckGraceMs: 30000\n');

        addMissingConfigValues(configPath);

        const config = yaml.parse(fs.readFileSync(configPath, 'utf8'));
        expect(config.generationAckGraceMs).toBe(30000);
        expect(config.luker?.generationAckGraceMs).toBeUndefined();
    });

    test('migrates the SILLYTAVERN_LUKER_ prefixed environment variable', () => {
        const releasedEnvKey = 'SILLYTAVERN_LUKER_GENERATIONACKGRACEMS';
        const migratedEnvKey = 'SILLYTAVERN_GENERATIONACKGRACEMS';
        delete process.env[migratedEnvKey];
        process.env[releasedEnvKey] = '30000';

        try {
            addMissingConfigValues(configPath);

            expect(process.env[migratedEnvKey]).toBe('30000');
            expect(process.env[releasedEnvKey]).toBeUndefined();
        } finally {
            delete process.env[releasedEnvKey];
            delete process.env[migratedEnvKey];
        }
    });

    const readConfig = () => yaml.parse(fs.readFileSync(configPath, 'utf8'));

    test.each([false, true])('moves privateAddressWhitelist.enabled: %p to mode auto', (oldValue) => {
        fs.writeFileSync(configPath, yaml.stringify({ privateAddressWhitelist: { enabled: oldValue } }));

        addMissingConfigValues(configPath);

        const config = readConfig();
        expect(config.privateAddressWhitelist.mode).toBe('auto');
        expect(config.privateAddressWhitelist).not.toHaveProperty('enabled');
    });

    test('keeps an explicit private request filter mode on later runs', () => {
        fs.writeFileSync(configPath, yaml.stringify({ privateAddressWhitelist: { enabled: true } }));
        addMissingConfigValues(configPath);

        const config = readConfig();
        config.privateAddressWhitelist.mode = false;
        fs.writeFileSync(configPath, yaml.stringify(config));
        addMissingConfigValues(configPath);

        expect(readConfig().privateAddressWhitelist.mode).toBe(false);
    });

    test('adds mode auto to a config without the private request filter section', () => {
        addMissingConfigValues(configPath);

        expect(readConfig().privateAddressWhitelist.mode).toBe('auto');
    });

    test('keeps lists the user shortened when new keys are added', () => {
        fs.writeFileSync(configPath, yaml.stringify({
            whitelist: ['192.168.1.10'],
            requestProxy: { bypass: [] },
        }));

        addMissingConfigValues(configPath);

        const config = readConfig();
        expect(config.whitelist).toEqual(['192.168.1.10']);
        expect(config.requestProxy.bypass).toEqual([]);
        expect(config.requestProxy).toHaveProperty('enabled');
        expect(config.whitelistImportDomains).not.toHaveLength(0);
    });

    test.each(['false', 'true'])('keeps the private request filter environment value %s under the new key', (value) => {
        process.env[oldFilterEnvKey] = value;

        addMissingConfigValues(configPath);

        expect(process.env[newFilterEnvKey]).toBe(value);
        expect(process.env[oldFilterEnvKey]).toBeUndefined();
    });

    test('defaults brand-new mobile installs with native sqlite to storage.mode sqlite without altering desktop or existing installs', () => {
        // Brand-new mobile config.yaml (missing on disk) defaults to sqlite when native sqlite is available.
        const freshMobilePath = path.join(tempDirectory, 'fresh-mobile-config.yaml');
        addMissingConfigValues(freshMobilePath, { isMobile: true, hasNativeSqlite: true });
        expect(yaml.parse(fs.readFileSync(freshMobilePath, 'utf8')).storage.mode).toBe('sqlite');

        // Brand-new desktop config.yaml defaults to fs even when native sqlite is present.
        const freshDesktopPath = path.join(tempDirectory, 'fresh-desktop-config.yaml');
        addMissingConfigValues(freshDesktopPath, { isMobile: false, hasNativeSqlite: true });
        expect(yaml.parse(fs.readFileSync(freshDesktopPath, 'utf8')).storage.mode).toBe('fs');

        // Existing mobile config.yaml without a storage section keeps fs on upgrade.
        fs.writeFileSync(configPath, '{}\n');
        addMissingConfigValues(configPath, { isMobile: true, hasNativeSqlite: true });
        expect(readConfig().storage.mode).toBe('fs');

        // Existing mobile config.yaml explicitly on fs stays fs on upgrade.
        fs.writeFileSync(configPath, yaml.stringify({ storage: { mode: 'fs' } }));
        addMissingConfigValues(configPath, { isMobile: true, hasNativeSqlite: true });
        expect(readConfig().storage.mode).toBe('fs');
    });
});
