// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import process from 'node:process';
import { runFrontendBuild, runLegacyVendorBuild } from './index.js';

/**
 * Writes a JSON result envelope atomically so the parent process never observes
 * a partial file.
 * @param {string} resultPath
 * @param {object} payload
 */
function writeResultAtomic(resultPath, payload) {
    const tempPath = `${resultPath}.tmp.${process.pid}`;
    fs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tempPath, resultPath);
}

async function main() {
    const jobSpecPath = process.argv[2];
    if (!jobSpecPath) {
        throw new Error('Missing frontend bundle worker job specification path.');
    }

    const job = JSON.parse(fs.readFileSync(jobSpecPath, 'utf8'));
    if (!job || typeof job !== 'object' || typeof job.resultPath !== 'string' || !job.resultPath) {
        throw new Error('Invalid frontend bundle worker job specification.');
    }

    if (typeof job.dataRoot === 'string' && job.dataRoot.length > 0) {
        globalThis.DATA_ROOT = job.dataRoot;
    }

    try {
        let result;
        if (job.mode === 'frontend-bundle') {
            result = await runFrontendBuild(job.options || {});
        } else if (job.mode === 'legacy-vendor') {
            result = await runLegacyVendorBuild(job.options || {});
        } else {
            throw new Error(`Unsupported frontend bundle worker mode: ${String(job.mode)}`);
        }
        writeResultAtomic(job.resultPath, { ok: true, result });
    } catch (error) {
        const serializedError = {
            name: error instanceof Error ? error.name : 'Error',
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
        };
        try {
            writeResultAtomic(job.resultPath, { ok: false, error: serializedError });
        } catch {
            // Fall through and let stderr + non-zero exit code report failure.
        }
        console.error(serializedError.stack || serializedError.message);
        process.exitCode = 1;
    }
}

await main();
