import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENTRYPOINT_PATH = path.join(REPO_ROOT, 'docker', 'docker-entrypoint.sh');

/** @type {string[]} */
const tempDirs = [];

function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('docker-entrypoint.sh prebuilt startup contract', () => {
    test('start_sillytavern propagates LUKER_PREBUILT_BUNDLES_DIR while respecting explicit overrides', () => {
        // Execute start_sillytavern logic from docker-entrypoint.sh under POSIX /bin/sh with stubbed npm/node binaries.
        const appRoot = makeTempDir('luker-entrypoint-');
        const fakeBin = path.join(appRoot, 'fake-bin');
        fs.mkdirSync(fakeBin, { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'default'), { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'config'), { recursive: true });
        fs.mkdirSync(path.join(appRoot, 'dist', '_prebuilt-bundles'), { recursive: true });
        fs.writeFileSync(path.join(appRoot, 'default', 'config.yaml'), 'port: 8000\n', 'utf8');

        const captureFile = path.join(appRoot, 'captured-node-env.json');
        fs.writeFileSync(path.join(fakeBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        fs.writeFileSync(
            path.join(fakeBin, 'node'),
            [
                '#!/bin/sh',
                `printf '%s' "\${LUKER_PREBUILT_BUNDLES_DIR-<UNSET>}" > ${JSON.stringify(captureFile)}`,
                'exit 0',
                '',
            ].join('\n'),
            { mode: 0o755 },
        );

        // Extract start_sillytavern() definition from docker-entrypoint.sh so /proc/mounts Linux-only preamble is not required on macOS/BSD hosts.
        const entrypointSource = fs.readFileSync(ENTRYPOINT_PATH, 'utf8');
        const fnEndIdx = entrypointSource.indexOf('\n}\n');
        expect(fnEndIdx).toBeGreaterThan(-1);
        const startFnScript = `${entrypointSource.slice(0, fnEndIdx + 3)}\nstart_sillytavern "" "$@"\n`;
        const harnessScript = path.join(appRoot, 'run-start.sh');
        fs.writeFileSync(harnessScript, startFnScript, { mode: 0o755 });

        const baseEnv = {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`,
        };
        delete baseEnv.LUKER_PREBUILT_BUNDLES_DIR;

        // Unset env -> resolves $(pwd)/dist/_prebuilt-bundles
        const unsetRun = spawnSync('/bin/sh', [harnessScript], { cwd: appRoot, env: baseEnv, encoding: 'utf8' });
        expect(unsetRun.status).toBe(0);
        expect(fs.readFileSync(captureFile, 'utf8')).toBe(path.join(fs.realpathSync(appRoot), 'dist', '_prebuilt-bundles'));

        // Explicit custom path -> preserved
        const customRun = spawnSync('/bin/sh', [harnessScript], {
            cwd: appRoot,
            env: { ...baseEnv, LUKER_PREBUILT_BUNDLES_DIR: '/custom/bundles' },
            encoding: 'utf8',
        });
        expect(customRun.status).toBe(0);
        expect(fs.readFileSync(captureFile, 'utf8')).toBe('/custom/bundles');

        // Explicit empty string -> preserved (allows opt-out of prebuilt mode)
        const optOutRun = spawnSync('/bin/sh', [harnessScript], {
            cwd: appRoot,
            env: { ...baseEnv, LUKER_PREBUILT_BUNDLES_DIR: '' },
            encoding: 'utf8',
        });
        expect(optOutRun.status).toBe(0);
        expect(fs.readFileSync(captureFile, 'utf8')).toBe('');
    });
});
