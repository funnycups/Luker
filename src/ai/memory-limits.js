// SPDX-License-Identifier: AGPL-3.0-or-later

import { detectEffectiveMemoryBytes } from '../util/memory-budget.js';

export { detectEffectiveMemoryBytes };

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

// downstream-limit(hardware): container cgroup / V8 heap bounds preventing a single
// sandboxed bash invocation from triggering OOMKill (exit 137) while preserving
// normal upper bounds on high-memory hosts.
const LIVE_AND_INPUT_MIN_BYTES = 16 * MIB;
const LIVE_AND_INPUT_MAX_BYTES = 512 * MIB;
const OUTPUT_MIN_BYTES = 8 * MIB;
const OUTPUT_MAX_BYTES = 256 * MIB;
const STRING_MIN_BYTES = 8 * MIB;
const STRING_MAX_BYTES = 64 * MIB;
const DB_AND_ARCHIVE_MIN_BYTES = 16 * MIB;
const DB_AND_ARCHIVE_MAX_BYTES = 256 * MIB;
const FS_MIN_BYTES = 32 * MIB;
const FS_MAX_BYTES = 1 * GIB;

function isPositiveFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function clampBytes(value, minBytes, maxBytes) {
    return Math.max(minBytes, Math.min(maxBytes, Math.floor(value)));
}

/**
 * Derive memory-proportional `just-bash` `ExecutionLimits` from the process's
 * effective memory ceiling. Intentionally leaves wall-clock timeouts untouched
 * because cancellation is driven by `AbortSignal`.
 *
 * @param {number} [effectiveMemoryBytes]
 * @returns {import('just-bash').ExecutionLimits}
 */
export function computeBashExecutionLimits(effectiveMemoryBytes = undefined) {
    let budget;
    if (effectiveMemoryBytes === undefined) {
        budget = detectEffectiveMemoryBytes();
    } else if (isPositiveFinite(effectiveMemoryBytes)) {
        budget = Math.floor(effectiveMemoryBytes);
    } else {
        throw new RangeError(`memory-limits: effectiveMemoryBytes must be a positive finite number, got ${String(effectiveMemoryBytes)}`);
    }

    const maxLiveBytes = clampBytes(budget / 16, LIVE_AND_INPUT_MIN_BYTES, LIVE_AND_INPUT_MAX_BYTES);
    const maxInputBytes = clampBytes(budget / 16, LIVE_AND_INPUT_MIN_BYTES, LIVE_AND_INPUT_MAX_BYTES);
    const maxOutputSize = clampBytes(budget / 32, OUTPUT_MIN_BYTES, OUTPUT_MAX_BYTES);
    const maxStringLength = clampBytes(budget / 32, STRING_MIN_BYTES, STRING_MAX_BYTES);
    const maxDatabaseBytes = clampBytes(budget / 16, DB_AND_ARCHIVE_MIN_BYTES, DB_AND_ARCHIVE_MAX_BYTES);
    const maxArchiveBytes = clampBytes(budget / 16, DB_AND_ARCHIVE_MIN_BYTES, DB_AND_ARCHIVE_MAX_BYTES);
    const maxFileSystemBytes = clampBytes(budget / 8, FS_MIN_BYTES, FS_MAX_BYTES);

    return {
        maxLiveBytes,
        maxInputBytes,
        maxOutputSize,
        maxDatabaseResultBytes: maxOutputSize,
        maxStringLength,
        maxHeredocSize: maxStringLength,
        maxDatabaseBytes,
        maxArchiveBytes,
        maxArchiveCompressedBytes: maxInputBytes,
        maxArchiveEntryBytes: maxInputBytes,
        maxFileSystemBytes,
    };
}
