#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import storage from 'node-persist';
import yaml from 'yaml';

import { serverDirectory } from '../src/server-directory.js';
import initRequestProxy, {
    captureRequestProxyState,
    parseProxyBypassList,
    restoreRequestProxyState,
} from '../src/request-proxy.js';
import { createOsSystemProxyResolver } from '../src/system-proxy.js';
import { DEFAULT_ONBOARDING_RING, getUpdateRing, normalizeUpdateRing } from '../src/update-settings.js';
import { executeServerUpdate } from '../src/updater.js';
import { getConfigEnvKeys } from '../src/util.js';
import { redactText } from '../src/util/redact.js';

/**
 * Parses CLI arguments for the Luker self-update CLI.
 * @param {string[]} [argv]
 * @returns {{ ring: 'release' | 'prerelease' | 'dev' | null, help: boolean, configPath: string | null, dataRoot: string | null }}
 */
export function parseUpdateCliArgs(argv = process.argv.slice(2)) {
    let ring = null;
    let help = false;
    let configPath = null;
    let dataRoot = null;
    const ignoreUnknownArgs = argv.some((item) => String(item ?? '') === '--ignore-unknown-args');

    const readValue = (flag, inlineValue, index) => {
        if (inlineValue !== undefined) {
            return { value: inlineValue, nextIndex: index };
        }
        const nextArg = argv[index + 1];
        if (nextArg === undefined || nextArg.startsWith('-')) {
            throw new Error(`Missing value for ${flag}.`);
        }
        return { value: nextArg, nextIndex: index + 1 };
    };

    for (let i = 0; i < argv.length; i += 1) {
        const arg = String(argv[i] ?? '');
        if (arg === '--ignore-unknown-args') {
            continue;
        }
        if (arg === '-h' || arg === '--help') {
            help = true;
            continue;
        }

        const eqIndex = arg.indexOf('=');
        const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
        const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;

        if (flag === '--ring') {
            const parsed = readValue('--ring', inlineValue, i);
            i = parsed.nextIndex;
            const normalized = normalizeUpdateRing(parsed.value);
            if (!normalized) {
                throw new Error(`Invalid --ring value: ${parsed.value}. Expected release, prerelease, or dev.`);
            }
            ring = normalized;
            continue;
        }

        if (flag === '--configPath') {
            const parsed = readValue('--configPath', inlineValue, i);
            i = parsed.nextIndex;
            configPath = parsed.value;
            continue;
        }

        if (flag === '--dataRoot') {
            const parsed = readValue('--dataRoot', inlineValue, i);
            i = parsed.nextIndex;
            dataRoot = parsed.value;
            continue;
        }

        if (ignoreUnknownArgs) {
            continue;
        }

        throw new Error(`Unknown option: ${arg}`);
    }

    return { ring, help, configPath, dataRoot };
}

/**
 * Resolves the configured `dataRoot` without creating config or data directories.
 * @param {{ repoDir?: string, configPath?: string | null, dataRoot?: string | null, env?: NodeJS.ProcessEnv }} [options]
 * @returns {string}
 */
export function resolveUpdateCliDataRoot({
    repoDir = serverDirectory,
    configPath = null,
    dataRoot = null,
    env = process.env,
} = {}) {
    if (typeof dataRoot === 'string' && dataRoot.trim()) {
        return path.resolve(repoDir, dataRoot.trim());
    }

    for (const envKey of getConfigEnvKeys('dataRoot')) {
        const envValue = env?.[envKey];
        if (typeof envValue === 'string' && envValue.trim()) {
            return path.resolve(repoDir, envValue.trim());
        }
    }

    const candidates = configPath
        ? [path.resolve(repoDir, configPath)]
        : [
            path.join(repoDir, 'config.yaml'),
            path.join(repoDir, 'default', 'config.yaml'),
        ];

    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) {
            continue;
        }
        const parsed = yaml.parse(fs.readFileSync(candidate, 'utf8'));
        const configuredRoot = typeof parsed?.dataRoot === 'string' ? parsed.dataRoot.trim() : '';
        if (configuredRoot) {
            return path.resolve(repoDir, configuredRoot);
        }
    }

    return path.resolve(repoDir, 'data');
}

function defaultLogHandler(entry) {
    const safeMessage = redactText(entry.message);
    if (entry.level === 'error') {
        console.error(safeMessage);
    } else if (entry.level === 'warn') {
        console.warn(safeMessage);
    } else {
        console.log(safeMessage);
    }
}

function parseCliBooleanEnv(rawValue, fallback) {
    const normalized = String(rawValue ?? '').trim().toLowerCase();
    if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
        return true;
    }
    if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
        return false;
    }
    return fallback;
}

/**
 * Reads the first matching environment variable for a Luker config key.
 * @param {string} configKey
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {string | undefined}
 */
function readEnvConfigValue(configKey, env) {
    for (const envKey of getConfigEnvKeys(configKey)) {
        const value = env?.[envKey];
        if (value !== undefined && String(value).trim() !== '') {
            return String(value).trim();
        }
    }
    return undefined;
}

/**
 * Loads raw YAML config object from explicit `configPath`, or `config.yaml`
 * layered over `default/config.yaml` without creating files.
 * @param {{ repoDir?: string, configPath?: string | null }} [options]
 * @returns {Record<string, any>}
 */
function loadUpdateCliYamlConfig({ repoDir = serverDirectory, configPath = null } = {}) {
    if (configPath) {
        const resolved = path.resolve(repoDir, configPath);
        if (!fs.existsSync(resolved)) {
            return {};
        }
        return yaml.parse(fs.readFileSync(resolved, 'utf8')) || {};
    }

    const defaultPath = path.join(repoDir, 'default', 'config.yaml');
    const localPath = path.join(repoDir, 'config.yaml');
    const defaultCfg = fs.existsSync(defaultPath)
        ? (yaml.parse(fs.readFileSync(defaultPath, 'utf8')) || {})
        : {};
    const localCfg = fs.existsSync(localPath)
        ? (yaml.parse(fs.readFileSync(localPath, 'utf8')) || {})
        : {};

    return {
        ...defaultCfg,
        ...localCfg,
        requestProxy: {
            ...(defaultCfg?.requestProxy || {}),
            ...(localCfg?.requestProxy || {}),
        },
    };
}

/**
 * Resolves proxy settings for the standalone update CLI using the same
 * configuration keys and precedence as the main Luker server.
 * @param {{ repoDir?: string, configPath?: string | null, env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 * @returns {{ enabled: boolean, url: string, bypass: string[], systemProxyFile: string, systemProxyUrl: string, systemProxyBypass: string[] }}
 */
export function resolveUpdateCliProxySettings({
    repoDir = serverDirectory,
    configPath = null,
    env = process.env,
} = {}) {
    const cfg = loadUpdateCliYamlConfig({ repoDir, configPath });
    const proxySection = cfg?.requestProxy || {};

    const envEnabled = readEnvConfigValue('requestProxy.enabled', env);
    const enabled = envEnabled !== undefined
        ? parseCliBooleanEnv(envEnabled, Boolean(proxySection.enabled))
        : Boolean(proxySection.enabled);

    const envUrl = readEnvConfigValue('requestProxy.url', env);
    const url = envUrl !== undefined ? envUrl : String(proxySection.url ?? '').trim();

    const envBypass = readEnvConfigValue('requestProxy.bypass', env);
    const bypass = envBypass !== undefined
        ? parseProxyBypassList(envBypass)
        : parseProxyBypassList(proxySection.bypass);

    const systemProxyFile = String(env?.LUKER_SYSTEM_PROXY_FILE ?? '').trim();
    const systemProxyUrl = String(env?.LUKER_SYSTEM_PROXY_URL ?? '').trim();
    const systemProxyBypass = parseProxyBypassList(env?.LUKER_SYSTEM_PROXY_BYPASS ?? '');

    return {
        enabled,
        url,
        bypass,
        systemProxyFile,
        systemProxyUrl,
        systemProxyBypass,
    };
}

/**
 * Executes the ring-aware Luker self-update CLI flow.
 * @param {{
 *   argv?: string[],
 *   repoDir?: string,
 *   configPath?: string | null,
 *   dataRoot?: string | null,
 *   storageDir?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   apiBase?: string,
 *   npmRegistryBase?: string,
 *   fetchImpl?: typeof fetch,
 *   skipDependencyInstall?: boolean,
 *   osSystemProxyResolver?: ((url: string) => string | Promise<string>) | null,
 *   onLog?: (entry: { timestamp: number, level: 'info'|'warn'|'error', message: string }) => void,
 * }} [options]
 */
export async function runUpdateCli(options = {}) {
    const parsed = parseUpdateCliArgs(options.argv ?? process.argv.slice(2));
    if (parsed.help) {
        console.log('Usage: node scripts/update-cli.mjs [--ring release|prerelease|dev] [--configPath <path>] [--dataRoot <path>] [--ignore-unknown-args]');
        return { help: true, ring: null, result: null };
    }

    const repoDir = options.repoDir || serverDirectory;
    const effectiveConfigPath = options.configPath ?? parsed.configPath;
    const effectiveEnv = options.env ?? process.env;
    const onLog = options.onLog ?? defaultLogHandler;

    let activeRing = parsed.ring;
    if (!activeRing) {
        const resolvedDataRoot = resolveUpdateCliDataRoot({
            repoDir,
            configPath: effectiveConfigPath,
            dataRoot: options.dataRoot ?? parsed.dataRoot,
            env: effectiveEnv,
        });
        const storageDir = options.storageDir ?? path.join(resolvedDataRoot, '_storage');
        let savedRing = null;
        if (fs.existsSync(storageDir) && fs.statSync(storageDir).isDirectory()) {
            await storage.init({
                dir: storageDir,
                ttl: false,
                expiredInterval: 0,
            });
            savedRing = await getUpdateRing();
        }
        activeRing = savedRing ?? DEFAULT_ONBOARDING_RING;
    }

    const proxySnapshot = captureRequestProxyState();
    try {
        const proxySettings = resolveUpdateCliProxySettings({
            repoDir,
            configPath: effectiveConfigPath,
            env: effectiveEnv,
        });
        const osSystemProxyResolver = options.osSystemProxyResolver !== undefined
            ? options.osSystemProxyResolver
            : createOsSystemProxyResolver({ env: effectiveEnv });

        initRequestProxy({
            ...proxySettings,
            osSystemProxyResolver,
            enableKeepAlive: false,
            privateRequestFilterEnabled: false,
            quiet: true,
        });

        onLog({
            timestamp: Date.now(),
            level: 'info',
            message: `Updating Luker using '${activeRing}' ring...`,
        });

        const result = await executeServerUpdate({
            ring: activeRing,
            repoDir,
            apiBase: options.apiBase,
            npmRegistryBase: options.npmRegistryBase,
            fetchImpl: options.fetchImpl,
            skipDependencyInstall: options.skipDependencyInstall,
            onLog,
        });

        return { ring: activeRing, result };
    } finally {
        restoreRequestProxyState(proxySnapshot);
    }
}

function isExecutedDirectly() {
    const entryPath = process.argv[1];
    if (!entryPath) {
        return false;
    }
    try {
        return fs.realpathSync(entryPath) === fs.realpathSync(fileURLToPath(import.meta.url));
    } catch {
        return false;
    }
}

if (isExecutedDirectly()) {
    runUpdateCli().catch((error) => {
        console.error(redactText(error?.message || error));
        process.exitCode = 1;
    });
}
