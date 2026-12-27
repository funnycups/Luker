// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const SCRATCH_ROOT_PATTERN = /^luker-ai-scratch-(\d+)-/;

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === 'EPERM';
    }
}

/**
 * Remove orphaned `luker-ai-scratch-<pid>-*` directories left behind by prior
 * processes that terminated abnormally (e.g. SIGKILL / OOMKill). Live PIDs and
 * the current process are left untouched.
 *
 * @param {string} [baseDir]
 * @returns {number} Number of stale scratch root directories removed
 */
export function cleanupStaleScratchDirs(baseDir = os.tmpdir()) {
    let entries;
    try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return 0;
        throw err;
    }
    let removed = 0;
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const match = SCRATCH_ROOT_PATTERN.exec(entry.name);
        if (!match) continue;
        const pid = Number(match[1]);
        if (pid === process.pid || isPidAlive(pid)) continue;
        try {
            fs.rmSync(path.join(baseDir, entry.name), { recursive: true, force: true });
            removed += 1;
        } catch (err) {
            console.error(`[ai-service] Failed to remove stale scratch dir "${entry.name}":`, err?.message || err);
        }
    }
    return removed;
}
