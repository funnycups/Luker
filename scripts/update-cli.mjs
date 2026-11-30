#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import storage from 'node-persist';
import yaml from 'yaml';

import { serverDirectory } from '../src/server-directory.js';
import { DEFAULT_ONBOARDING_RING, getUpdateRing, normalizeUpdateRing } from '../src/update-settings.js';
import { executeServerUpdate } from '../src/updater.js';
import { getConfigEnvKeys } from '../src/util.js';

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
    if (entry.level === 'error') {
        console.error(entry.message);
    } else if (entry.level === 'warn') {
        console.warn(entry.message);
    } else {
        console.log(entry.message);
    }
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
    const onLog = options.onLog ?? defaultLogHandler;

    let activeRing = parsed.ring;
    if (!activeRing) {
        const resolvedDataRoot = resolveUpdateCliDataRoot({
            repoDir,
            configPath: options.configPath ?? parsed.configPath,
            dataRoot: options.dataRoot ?? parsed.dataRoot,
            env: options.env ?? process.env,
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
        console.error(error?.message || error);
        process.exitCode = 1;
    });
}
