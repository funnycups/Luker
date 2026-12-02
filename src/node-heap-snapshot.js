// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * On-demand Node.js backend V8 heap snapshot and memory telemetry.
 *
 * Streams `v8.getHeapSnapshot()` directly to an artifact file under the shared
 * capture directory without buffering the full snapshot in Node's heap, so it
 * works safely across Web, Desktop, Android, HarmonyOS, and iOS.
 */
import { createWriteStream, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import v8 from 'node:v8';

const CAPTURE_DIR_NAME = 'renderer-capture';

let nodeHeapInFlight = false;

export function captureDir() {
    return path.join(globalThis.DATA_ROOT, CAPTURE_DIR_NAME);
}

export function artifactPath(name) {
    return path.join(captureDir(), name);
}

export function removeArtifact(name) {
    rmSync(artifactPath(name), { force: true });
}

function formatStamp() {
    const now = new Date();
    const pad = (value, width = 2) => String(value).padStart(width, '0');
    return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
        + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
        + `-${pad(now.getMilliseconds(), 3)}`;
}

/**
 * Captures a V8 heap snapshot of the Node.js backend process into `artifactDir`
 * with a single-flight lock so concurrent requests cannot double memory usage.
 *
 * @param {{
 *   artifactDir?: string,
 *   createSnapshotStream?: () => NodeJS.ReadableStream,
 *   onNameCreated?: (name: string) => void,
 * }} [options]
 * @returns {Promise<{ name: string, bytes: number }>}
 */
export async function captureNodeHeapSnapshot({
    artifactDir = captureDir(),
    createSnapshotStream = () => v8.getHeapSnapshot(),
    onNameCreated = null,
} = {}) {
    if (nodeHeapInFlight) {
        const error = new Error('node-heap-snapshot: a backend heap capture is already running');
        error.status = 409;
        throw error;
    }

    nodeHeapInFlight = true;
    const name = `luker-node-heap-${formatStamp()}.heapsnapshot`;
    const filePath = path.join(artifactDir, name);

    try {
        mkdirSync(artifactDir, { recursive: true });
        onNameCreated?.(name);

        const source = createSnapshotStream();
        const target = createWriteStream(filePath, { flags: 'w' });
        await pipeline(source, target);

        const bytes = statSync(filePath).size;
        return { name, bytes };
    } catch (error) {
        rmSync(filePath, { force: true });
        throw error;
    } finally {
        nodeHeapInFlight = false;
    }
}

export function isNodeHeapCaptureRunning() {
    return nodeHeapInFlight;
}

/**
 * Returns a point-in-time snapshot of the Node.js backend's memory usage and
 * V8 heap statistics.
 */
export function readNodeMemoryStats() {
    return {
        timestamp: new Date().toISOString(),
        pid: process.pid,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        memoryUsage: process.memoryUsage(),
        heapStatistics: v8.getHeapStatistics(),
    };
}
