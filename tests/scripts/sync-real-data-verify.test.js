import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SYNC_VERIFY_PATH = path.join(REPO_ROOT, 'scripts', 'sync-real-data-verify.js');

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

describe('scripts/sync-real-data-verify.js', () => {
    test('loads server sync modules in a fresh unconfigured Node process without config-path crash', () => {
        const scratchDir = makeTempDir('luker-sync-verify-cli-');
        const missingSourceDir = path.join(scratchDir, 'missing-source-user');

        const result = spawnSync(process.execPath, [SYNC_VERIFY_PATH, '--source', missingSourceDir], {
            cwd: scratchDir,
            encoding: 'utf8',
        });

        expect(result.stderr).not.toContain('No config file path set');
        expect(result.stderr).toContain(`Source data root not found: ${missingSourceDir}`);
        expect(result.status).toBe(1);
    });
});
