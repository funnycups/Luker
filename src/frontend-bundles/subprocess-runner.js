// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import isDocker from 'is-docker';
import { serverDirectory } from '../server-directory.js';
import { resolveCachedFrontendBuild } from './index.js';

const WORKER_SCRIPT_PATH = path.join(serverDirectory, 'src', 'frontend-bundles', 'build-worker.js');

const DENO_WORKER_FLAGS = Object.freeze([
    'run',
    '--allow-run',
    '--allow-net',
    '--allow-read',
    '--allow-write',
    '--allow-sys',
    '--allow-env',
]);

/**
 * Builds the runtime-appropriate command, argument vector, and environment to
 * execute an isolated frontend bundle worker script across Node, Bun, Deno, and
 * Electron runtimes.
 * @param {string} workerScriptPath
 * @param {string[]} workerArgs
 * @param {{ execPath?: string, isDeno?: boolean, isElectron?: boolean, env?: NodeJS.ProcessEnv }} [runtime]
 * @returns {{ command: string, args: string[], env: NodeJS.ProcessEnv }}
 */
export function buildWorkerSpawnCommand(
    workerScriptPath,
    workerArgs = [],
    {
        execPath = process.execPath,
        isDeno = typeof globalThis.Deno !== 'undefined',
        isElectron = Boolean(process.versions?.electron),
        env = process.env,
    } = {},
) {
    const workerEnv = { ...env };
    if (isDeno) {
        return {
            command: execPath,
            args: [...DENO_WORKER_FLAGS, workerScriptPath, ...workerArgs],
            env: workerEnv,
        };
    }
    if (isElectron) {
        workerEnv.ELECTRON_RUN_AS_NODE = '1';
    }
    return {
        command: execPath,
        args: [workerScriptPath, ...workerArgs],
        env: workerEnv,
    };
}

/**
 * Spawns a short-lived worker process so heavy bundler runtimes (`webpack`,
 * `@rollup/wasm-node`, `terser`) and their non-shrinkable WASM linear memory
 * are reclaimed completely by the OS as soon as compilation finishes.
 * @param {{ mode: 'frontend-bundle' | 'legacy-vendor', options: Record<string, any> }} job
 * @returns {Promise<any>}
 */
async function executeBuildWorker(job) {
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-bundle-worker-'));
    const jobSpecPath = path.join(jobDir, 'job.json');
    const resultPath = path.join(jobDir, 'result.json');

    try {
        const spec = {
            mode: job.mode,
            resultPath,
            dataRoot: typeof globalThis.DATA_ROOT === 'string' ? globalThis.DATA_ROOT : null,
            options: job.options,
        };
        fs.writeFileSync(jobSpecPath, `${JSON.stringify(spec)}\n`, 'utf8');

        const { command, args, env } = buildWorkerSpawnCommand(WORKER_SCRIPT_PATH, [jobSpecPath]);
        const { code, signal } = await new Promise((resolve, reject) => {
            const child = spawn(command, args, {
                cwd: process.cwd(),
                env,
                stdio: ['ignore', 'inherit', 'inherit'],
            });
            child.once('error', reject);
            child.once('close', (exitCode, exitSignal) => {
                resolve({ code: exitCode, signal: exitSignal });
            });
        });

        let envelope = null;
        if (fs.existsSync(resultPath)) {
            envelope = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
        }

        if (code !== 0 || !envelope?.ok) {
            const errMessage = envelope?.error?.message
                || (signal
                    ? `Frontend bundle worker terminated by signal ${signal}.`
                    : `Frontend bundle worker failed with exit code ${String(code)}.`);
            const err = new Error(errMessage);
            if (typeof envelope?.error?.name === 'string' && envelope.error.name) {
                err.name = envelope.error.name;
            }
            throw err;
        }

        return envelope.result;
    } finally {
        fs.rmSync(jobDir, { recursive: true, force: true });
    }
}

/**
 * Runs the dual-stage frontend build with a zero-overhead in-process disk cache
 * fast-path. Only spawns a short-lived worker subprocess when compilation is
 * actually needed so the main server process never loads `@rollup/wasm-node`,
 * `webpack`, or `terser`.
 * @param {Parameters<import('./index.js').runFrontendBuild>[0]} [options]
 */
export async function runFrontendBuildInSubprocess(options = {}) {
    const inDocker = typeof options.isDockerRuntime === 'function'
        ? Boolean(options.isDockerRuntime())
        : Boolean(options.isDockerRuntime ?? isDocker());

    if (!options.forceRebuild) {
        const probe = await resolveCachedFrontendBuild({
            ...options,
            isDockerRuntime: inDocker,
        });
        if (probe.hit) {
            return {
                outputDir: probe.outputDir,
                manifest: probe.manifest,
                cacheVersion: probe.cacheVersion,
                skipped: true,
                warnings: [],
            };
        }
    }

    return executeBuildWorker({
        mode: 'frontend-bundle',
        options: {
            forceDist: options.forceDist,
            pruneCache: Boolean(options.pruneCache),
            minify: options.minify,
            publicDir: options.publicDir,
            outputDir: options.outputDir,
            cacheDir: options.cacheDir,
            forceRebuild: Boolean(options.forceRebuild),
            isDockerRuntime: inDocker,
        },
    });
}

/**
 * Runs the legacy Webpack vendor-only build in a short-lived worker subprocess.
 * @param {Parameters<import('./index.js').runLegacyVendorBuild>[0]} [options]
 * @returns {Promise<{ outputDir: string | null }>}
 */
export async function runLegacyVendorBuildInSubprocess(options = {}) {
    return executeBuildWorker({
        mode: 'legacy-vendor',
        options: {
            forceDist: Boolean(options.forceDist),
            pruneCache: Boolean(options.pruneCache),
            publicDir: options.publicDir,
        },
    });
}
