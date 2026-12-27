// SPDX-License-Identifier: AGPL-3.0-or-later

import os from 'node:os';
import process from 'node:process';
import v8 from 'node:v8';

import { HAS_WASM } from '../runtime-capabilities.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

// Embedded mobile hosts without Linux cgroups report whole-device RAM via
// os.totalmem() and large V8 address limits even when the OS enforces a much
// tighter per-app memory ceiling.
// downstream-limit(hardware): jitless mobile runtimes (iOS Jetsam / HarmonyOS sandbox) terminate embedded Node processes near ~512 MiB
const JITLESS_RUNTIME_CEILING_BYTES = 512 * MIB;
// downstream-limit(hardware): 64-bit Android embedded Node runtimes run under ~2 GiB old-space headroom
const ANDROID_RUNTIME_CEILING_BYTES = 2 * GIB;

// Server resident buffer bounds derived as fractions of the effective process
// memory ceiling. Upper bounds prevent unbounded diagnostic/cache retention on
// multi-gigabyte hosts; lower bounds keep single-entry capture functional under
// tight container limits.
// downstream-limit(hardware): bounds Request Inspector V8 heap retention to avoid container cgroup OOMKill (exit 137)
const REQUEST_INSPECTOR_MIN_BYTES = 4 * MIB;
// downstream-limit(hardware): bounds Request Inspector V8 heap retention (~6% of 4 GiB Node old-space)
const REQUEST_INSPECTOR_MAX_BYTES = 256 * MIB;

// downstream-limit(hardware): bounds unified console log ring V8 heap retention under tight container limits
const LOG_CAPTURE_MIN_BYTES = 4 * MIB;
// downstream-limit(hardware): bounds unified console log ring V8 heap retention (~6% of 4 GiB Node old-space)
const LOG_CAPTURE_MAX_BYTES = 256 * MIB;

// downstream-limit(hardware): bounds retained terminal delivery replay payloads under tight container limits
const DELIVERY_TASK_MIN_BYTES = 4 * MIB;
// downstream-limit(hardware): bounds retained terminal delivery replay payloads (~1.5% of 4 GiB Node old-space)
const DELIVERY_TASK_MAX_BYTES = 64 * MIB;

// downstream-limit(hardware): bounds shared character card + resource view cache under tight container limits
const CHARACTER_CACHE_MIN_BYTES = 4 * MIB;
// downstream-limit(hardware): bounds shared character card + resource view cache (~3% of 4 GiB Node old-space)
const CHARACTER_CACHE_MAX_BYTES = 128 * MIB;

// downstream-limit(hardware): bounds parsed JSON/SQLite document LRU cache under tight container limits
const JSON_FILE_CACHE_MIN_BYTES = 4 * MIB;
// downstream-limit(hardware): bounds parsed JSON/SQLite document LRU cache (~1.5% of 4 GiB Node old-space)
const JSON_FILE_CACHE_MAX_BYTES = 64 * MIB;

// downstream-limit(hardware): bounds 10-minute idempotency response snapshot LRU under tight container limits
const IDEMPOTENCY_MIN_BYTES = 2 * MIB;
// downstream-limit(hardware): bounds 10-minute idempotency response snapshot LRU (~0.8% of 4 GiB Node old-space)
const IDEMPOTENCY_MAX_BYTES = 32 * MIB;

// downstream-limit(hardware): bounds cached ComfyUI /object_info node dictionaries under tight container limits
const COMFY_OBJECT_INFO_MIN_BYTES = 4 * MIB;
// downstream-limit(hardware): bounds cached ComfyUI /object_info node dictionaries (~0.8% of 4 GiB Node old-space)
const COMFY_OBJECT_INFO_MAX_BYTES = 32 * MIB;

// downstream-limit(hardware): bounds world list metadata LRU cache under tight container limits
const WORLD_LIST_META_CACHE_MIN_BYTES = 2 * MIB;
// downstream-limit(hardware): bounds world list metadata LRU cache (~0.4% of 4 GiB Node old-space)
const WORLD_LIST_META_CACHE_MAX_BYTES = 16 * MIB;

function isPositiveFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function clampBytes(value, minBytes, maxBytes) {
    return Math.max(minBytes, Math.min(maxBytes, Math.floor(value)));
}

function formatMiB(bytesValue) {
    const mib = bytesValue / MIB;
    if (mib >= 10) {
        return `${Math.round(mib)} MiB`;
    }
    return `${Math.round(mib * 10) / 10} MiB`;
}

/**
 * Returns whether a configuration value selects automatic memory-aware sizing.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAutoBudgetValue(value) {
    if (value === undefined || value === null) {
        return true;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim().toLowerCase();
        return trimmed === '' || trimmed === 'auto';
    }
    return false;
}

/**
 * Detect the effective memory ceiling (in bytes) available to the current Node
 * process by taking the minimum valid bound across:
 * - `process.constrainedMemory()` (Linux cgroup v1/v2 container memory limit via libuv)
 * - `os.totalmem()` (host physical memory)
 * - `v8.getHeapStatistics().heap_size_limit` (V8 old-space ceiling / `--max-old-space-size`)
 *
 * @param {{
 *   constrainedMemory?: number | undefined,
 *   totalMem?: number | undefined,
 *   heapSizeLimit?: number | undefined,
 * }} [overrides]
 * @returns {number}
 */
export function detectEffectiveMemoryBytes(overrides = {}) {
    const rawTotalMem = overrides.totalMem !== undefined
        ? overrides.totalMem
        : os.totalmem();
    const rawConstrained = overrides.constrainedMemory !== undefined
        ? overrides.constrainedMemory
        : (typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0);
    const rawHeapLimit = overrides.heapSizeLimit !== undefined
        ? overrides.heapSizeLimit
        : v8.getHeapStatistics().heap_size_limit;

    const hostMem = isPositiveFinite(rawTotalMem) ? Math.floor(rawTotalMem) : 0;
    const candidates = [];

    // Ignore 0, undefined, and kernel PAGE_COUNTER_MAX sentinels exceeding host physical RAM.
    if (isPositiveFinite(rawConstrained) && (hostMem === 0 || rawConstrained <= hostMem)) {
        candidates.push(Math.floor(rawConstrained));
    }
    if (hostMem > 0) {
        candidates.push(hostMem);
    }
    if (isPositiveFinite(rawHeapLimit)) {
        candidates.push(Math.floor(rawHeapLimit));
    }

    if (candidates.length === 0) {
        throw new Error('memory-budget: unable to detect positive process memory ceiling');
    }

    return Math.min(...candidates);
}

/**
 * Resolve the effective server memory ceiling used to size core in-memory
 * buffers, applying embedded-mobile runtime ceilings when the host OS does not
 * expose per-app cgroup limits.
 *
 * @param {{
 *   effectiveMemoryBytes?: number | undefined,
 *   platform?: string,
 *   hasWasm?: boolean,
 * }} [options]
 * @returns {number}
 */
export function resolveEffectiveServerMemoryBytes({
    effectiveMemoryBytes = undefined,
    platform = process.platform,
    hasWasm = HAS_WASM,
} = {}) {
    let base;
    if (effectiveMemoryBytes === undefined) {
        base = detectEffectiveMemoryBytes();
    } else if (isPositiveFinite(effectiveMemoryBytes)) {
        base = Math.floor(effectiveMemoryBytes);
    } else {
        throw new RangeError(`memory-budget: effectiveMemoryBytes must be a positive finite number, got ${String(effectiveMemoryBytes)}`);
    }

    if (!hasWasm) {
        // downstream-limit(hardware): jitless mobile runtimes (iOS Jetsam / HarmonyOS sandbox) lack cgroup limits and abort near ~512 MiB
        return Math.min(base, JITLESS_RUNTIME_CEILING_BYTES);
    }
    if (platform === 'android') {
        // downstream-limit(hardware): 64-bit Android embedded Node runtimes run under ~2 GiB old-space headroom
        return Math.min(base, ANDROID_RUNTIME_CEILING_BYTES);
    }
    return base;
}

/**
 * Derive proportional byte budgets for core server in-memory buffers and caches
 * from the process's effective memory ceiling. Across 256 MiB – 4 GiB runtimes,
 * all eight resident budgets sum to ~21% of the detected ceiling.
 *
 * @param {{
 *   effectiveMemoryBytes?: number | undefined,
 *   platform?: string,
 *   hasWasm?: boolean,
 * }} [options]
 * @returns {Readonly<{
 *   effectiveMemoryBytes: number,
 *   requestInspectorBytes: number,
 *   logCaptureBytes: number,
 *   deliveryTaskBytes: number,
 *   characterCacheBytes: number,
 *   jsonFileCacheBytes: number,
 *   idempotencyBytes: number,
 *   comfyObjectInfoBytes: number,
 *   worldListMetaCacheBytes: number,
 * }>}
 */
export function computeServerMemoryBudgets(options = {}) {
    const effectiveMemoryBytes = resolveEffectiveServerMemoryBytes(options);

    return Object.freeze({
        effectiveMemoryBytes,
        requestInspectorBytes: clampBytes(
            effectiveMemoryBytes / 16,
            REQUEST_INSPECTOR_MIN_BYTES,
            REQUEST_INSPECTOR_MAX_BYTES,
        ),
        logCaptureBytes: clampBytes(
            effectiveMemoryBytes / 16,
            LOG_CAPTURE_MIN_BYTES,
            LOG_CAPTURE_MAX_BYTES,
        ),
        deliveryTaskBytes: clampBytes(
            effectiveMemoryBytes / 64,
            DELIVERY_TASK_MIN_BYTES,
            DELIVERY_TASK_MAX_BYTES,
        ),
        characterCacheBytes: clampBytes(
            effectiveMemoryBytes / 32,
            CHARACTER_CACHE_MIN_BYTES,
            CHARACTER_CACHE_MAX_BYTES,
        ),
        jsonFileCacheBytes: clampBytes(
            effectiveMemoryBytes / 64,
            JSON_FILE_CACHE_MIN_BYTES,
            JSON_FILE_CACHE_MAX_BYTES,
        ),
        idempotencyBytes: clampBytes(
            effectiveMemoryBytes / 128,
            IDEMPOTENCY_MIN_BYTES,
            IDEMPOTENCY_MAX_BYTES,
        ),
        comfyObjectInfoBytes: clampBytes(
            effectiveMemoryBytes / 128,
            COMFY_OBJECT_INFO_MIN_BYTES,
            COMFY_OBJECT_INFO_MAX_BYTES,
        ),
        worldListMetaCacheBytes: clampBytes(
            effectiveMemoryBytes / 256,
            WORLD_LIST_META_CACHE_MIN_BYTES,
            WORLD_LIST_META_CACHE_MAX_BYTES,
        ),
    });
}

/**
 * Emit an actionable warning when an explicit user configuration exceeds the
 * memory-aware recommendation for the detected process memory ceiling. Does not
 * mutate or clamp the user's configured value.
 *
 * @param {{
 *   configKey: string,
 *   configuredBytes: number,
 *   recommendedBytes: number,
 *   effectiveMemoryBytes: number,
 *   logger?: Pick<Console, 'warn'>,
 * }} params
 * @returns {boolean} true if a warning was emitted
 */
export function warnIfBudgetExceedsRecommended({
    configKey,
    configuredBytes,
    recommendedBytes,
    effectiveMemoryBytes,
    logger = console,
}) {
    if (!Number.isFinite(configuredBytes) || !Number.isFinite(recommendedBytes) || configuredBytes <= recommendedBytes) {
        return false;
    }
    logger?.warn?.(
        `[memory-budget] ${configKey} is set to ${formatMiB(configuredBytes)}, which exceeds the memory-aware recommendation of ${formatMiB(recommendedBytes)} for the detected ${formatMiB(effectiveMemoryBytes)} process memory ceiling. Set ${configKey} to "auto" in config.yaml to scale automatically.`,
    );
    return true;
}
