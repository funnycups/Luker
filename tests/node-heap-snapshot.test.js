// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { captureNodeHeapSnapshot, readNodeMemoryStats } from '../src/node-heap-snapshot.js';

describe('node-heap-snapshot', () => {
    let dir;

    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'luker-node-heap-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test('streams snapshot chunks to disk and returns name and byte count', async () => {
        const payload = '{"snapshot":{"meta":{}},"nodes":[],"edges":[],"strings":[]}';
        const result = await captureNodeHeapSnapshot({
            artifactDir: dir,
            createSnapshotStream: () => Readable.from(['{"snapshot":{"meta":{}},', '"nodes":[],"edges":[],"strings":[]}']),
        });

        expect(result.name).toMatch(/^luker-node-heap-.*\.heapsnapshot$/);
        expect(result.bytes).toBe(Buffer.byteLength(payload));
        const writtenPath = path.join(dir, result.name);
        expect(existsSync(writtenPath)).toBe(true);
        expect(statSync(writtenPath).size).toBe(result.bytes);
        expect(readFileSync(writtenPath, 'utf8')).toBe(payload);
    });

    test('enforces single-flight lock and releases it after completion', async () => {
        let releaseStream;
        const slowStream = new Readable({
            read() {
                if (!releaseStream) {
                    releaseStream = () => {
                        this.push('{"snapshot":{}}');
                        this.push(null);
                    };
                }
            },
        });

        const first = captureNodeHeapSnapshot({
            artifactDir: dir,
            createSnapshotStream: () => slowStream,
        });
        // Trigger first read so stream starts before second call
        await new Promise((r) => setTimeout(r, 10));

        await expect(captureNodeHeapSnapshot({
            artifactDir: dir,
            createSnapshotStream: () => Readable.from(['{}']),
        })).rejects.toThrow(/already running/i);

        releaseStream();
        const done = await first;
        expect(done.bytes).toBe(Buffer.byteLength('{"snapshot":{}}'));

        // Lock released after completion
        const second = await captureNodeHeapSnapshot({
            artifactDir: dir,
            createSnapshotStream: () => Readable.from(['{"ok":true}']),
        });
        expect(second.bytes).toBe(Buffer.byteLength('{"ok":true}'));
    });

    test('removes partial file and releases lock when snapshot stream errors', async () => {
        let capturedName = null;
        const failingStream = new Readable({
            read() {
                this.destroy(new Error('v8 snapshot failure'));
            },
        });

        await expect(captureNodeHeapSnapshot({
            artifactDir: dir,
            createSnapshotStream: () => failingStream,
            onNameCreated: (name) => { capturedName = name; },
        })).rejects.toThrow(/v8 snapshot failure/);

        expect(capturedName).toBeTruthy();
        expect(existsSync(path.join(dir, capturedName))).toBe(false);

        const next = await captureNodeHeapSnapshot({
            artifactDir: dir,
            createSnapshotStream: () => Readable.from(['{"recovered":true}']),
        });
        expect(next.bytes).toBeGreaterThan(0);
    });

    test('readNodeMemoryStats returns live Node memoryUsage and V8 heapStatistics', () => {
        const stats = readNodeMemoryStats();
        expect(stats.pid).toBe(process.pid);
        expect(stats.nodeVersion).toBe(process.version);
        expect(stats.memoryUsage.rss).toBeGreaterThan(0);
        expect(stats.memoryUsage.heapUsed).toBeGreaterThan(0);
        expect(stats.heapStatistics.heap_size_limit).toBeGreaterThan(0);
        expect(stats.heapStatistics.used_heap_size).toBeGreaterThan(0);
    });
});
