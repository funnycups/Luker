// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import v8 from 'node:v8';
import request from 'supertest';

let dataRoot;
let endpoints;
let nodeHeap;
let adminApp;

function makeApp(router) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'tester' } };
        next();
    });
    app.use('/api/debug/capture', router);
    return app;
}

beforeEach(async () => {
    dataRoot = mkdtempSync(path.join(tmpdir(), 'luker-data-'));
    globalThis.DATA_ROOT = dataRoot;
    jest.resetModules();

    endpoints = await import('../src/endpoints/renderer-capture.js');
    nodeHeap = await import('../src/node-heap-snapshot.js');
    adminApp = makeApp(endpoints.createRendererCaptureRouter({ isAdmin: () => true }));
});

afterEach(() => {
    jest.restoreAllMocks();
    delete globalThis.DATA_ROOT;
    rmSync(dataRoot, { recursive: true, force: true });
});

describe('debug capture endpoints', () => {
    test('refuses every capture route for a non-admin caller', async () => {
        const app = makeApp(endpoints.createRendererCaptureRouter({ isAdmin: () => false }));

        for (const call of [
            request(app).get('/api/debug/capture/status'),
            request(app).get('/api/debug/capture/memory'),
            request(app).post('/api/debug/capture/node-heap'),
            request(app).get('/api/debug/capture/artifact/foo.heapsnapshot'),
        ]) {
            const response = await call;
            expect(response.status).toBe(403);
        }
    });

    test('reports only backend node heap availability on status', async () => {
        const response = await request(adminApp).get('/api/debug/capture/status');

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ nodeHeapAvailable: true });
    });

    test('returns Node memory telemetry for admin callers', async () => {
        const response = await request(adminApp).get('/api/debug/capture/memory');

        expect(response.status).toBe(200);
        expect(response.body.memoryUsage.rss).toBeGreaterThan(0);
        expect(response.body.heapStatistics.heap_size_limit).toBeGreaterThan(0);
        expect(response.body.pid).toBe(process.pid);
    });

    test('captures a backend Node heap snapshot artifact in captureDir and deletes it after download', async () => {
        expect(nodeHeap.captureDir()).toBe(path.join(dataRoot, 'renderer-capture'));
        const fakeSnapshot = '{"snapshot":{"meta":{}},"nodes":[],"edges":[]}\n';
        jest.spyOn(v8, 'getHeapSnapshot').mockReturnValue(Readable.from([fakeSnapshot]));

        const captured = await request(adminApp).post('/api/debug/capture/node-heap');

        expect(captured.status).toBe(200);
        expect(captured.body.name).toMatch(/^luker-node-heap-.*\.heapsnapshot$/);
        expect(captured.body.bytes).toBe(Buffer.byteLength(fakeSnapshot));
        const expectedPath = nodeHeap.artifactPath(captured.body.name);
        expect(expectedPath).toBe(path.join(nodeHeap.captureDir(), captured.body.name));
        expect(existsSync(expectedPath)).toBe(true);

        // Stream the download over real HTTP instead of buffering via supertest,
        // because a long-lived Jest worker's heap snapshot can exceed superagent's
        // 200 MB default response-size cap.
        const httpServer = http.createServer(adminApp);
        await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
        let activeReq = null;
        let activeRes = null;
        try {
            const { port } = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
            const downloaded = await new Promise((resolve, reject) => {
                activeReq = http.get(
                    `http://127.0.0.1:${port}/api/debug/capture/artifact/${encodeURIComponent(captured.body.name)}`,
                    { agent: false },
                    (res) => {
                        activeRes = res;
                        let totalBytes = 0;
                        let prefix = '';
                        res.on('data', (chunk) => {
                            totalBytes += chunk.length;
                            if (prefix.length < 16) {
                                prefix += chunk.toString('utf8', 0, Math.min(chunk.length, 16 - prefix.length));
                            }
                        });
                        res.on('end', () => resolve({
                            status: res.statusCode,
                            headers: res.headers,
                            totalBytes,
                            prefix,
                        }));
                        res.on('error', reject);
                    },
                );
                activeReq.on('error', reject);
            });
            expect(downloaded.status).toBe(200);
            expect(downloaded.headers['content-disposition']).toContain('attachment');
            expect(downloaded.totalBytes).toBe(captured.body.bytes);
            expect(downloaded.prefix.startsWith('{')).toBe(true);
            // Wait a tick for Express res.download's post-send unlink callback to finish.
            await new Promise((resolve) => setImmediate(resolve));
            expect(existsSync(expectedPath)).toBe(false);

            const secondFetch = await request(adminApp).get(
                `/api/debug/capture/artifact/${encodeURIComponent(captured.body.name)}`,
            );
            expect(secondFetch.status).toBe(404);
        } finally {
            if (activeRes && !activeRes.destroyed) {
                activeRes.destroy();
            }
            if (activeReq && !activeReq.destroyed) {
                activeReq.destroy();
            }
            const closePromise = new Promise((resolve) => httpServer.close(() => resolve()));
            httpServer.closeIdleConnections?.();
            httpServer.closeAllConnections?.();
            await closePromise;
        }
    }, 60000);

    test('deletes the downloaded artifact even if globalThis.DATA_ROOT is cleared mid-download', async () => {
        mkdirSync(nodeHeap.captureDir(), { recursive: true });
        const artifactName = 'race-guard.heapsnapshot';
        const artifactFile = nodeHeap.artifactPath(artifactName);
        writeFileSync(artifactFile, 'x'.repeat(256 * 1024), 'utf8');

        const httpServer = http.createServer(adminApp);
        await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
        let activeReq = null;
        let activeRes = null;
        try {
            const { port } = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
            const downloaded = await new Promise((resolve, reject) => {
                activeReq = http.get(
                    `http://127.0.0.1:${port}/api/debug/capture/artifact/${encodeURIComponent(artifactName)}`,
                    { agent: false },
                    (res) => {
                        activeRes = res;
                        delete globalThis.DATA_ROOT;
                        let totalBytes = 0;
                        res.on('data', (chunk) => {
                            totalBytes += chunk.length;
                        });
                        res.on('end', () => resolve({ status: res.statusCode, totalBytes }));
                        res.on('error', reject);
                    },
                );
                activeReq.on('error', reject);
            });
            expect(downloaded.status).toBe(200);
            expect(downloaded.totalBytes).toBe(256 * 1024);
            await new Promise((resolve) => setImmediate(resolve));
            expect(existsSync(artifactFile)).toBe(false);
        } finally {
            if (activeRes && !activeRes.destroyed) {
                activeRes.destroy();
            }
            if (activeReq && !activeReq.destroyed) {
                activeReq.destroy();
            }
            const closePromise = new Promise((resolve) => httpServer.close(() => resolve()));
            httpServer.closeIdleConnections?.();
            httpServer.closeAllConnections?.();
            await closePromise;
        }
    }, 15000);

    test('rejects a name that escapes the artifact directory', async () => {
        const response = await request(adminApp).get('/api/debug/capture/artifact/..%2F..%2Fconfig.yaml');
        expect(response.status).toBe(400);
    });

    test('rejects a name that resolves to the capture directory itself', async () => {
        mkdirSync(nodeHeap.captureDir(), { recursive: true });

        for (const name of ['%2e', '%2e%2e']) {
            const response = await request(adminApp).get(`/api/debug/capture/artifact/${name}`);
            // Either the containment check rejects it or the router normalises
            // it away before a handler sees it; neither may serve anything.
            expect([400, 404]).toContain(response.status);
        }

        expect(existsSync(nodeHeap.captureDir())).toBe(true);
    }, 5000);

    test('answers a directory inside the artifact directory without touching it', async () => {
        const nested = path.join(nodeHeap.captureDir(), 'subdir');
        mkdirSync(nested, { recursive: true });

        const response = await request(adminApp).get('/api/debug/capture/artifact/subdir');
        expect(response.status).toBe(404);
        expect(existsSync(nested)).toBe(true);
    }, 5000);
});
