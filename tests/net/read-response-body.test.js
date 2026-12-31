// SPDX-License-Identifier: AGPL-3.0-or-later

import http from 'node:http';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import express from 'express';
import fetch from '../../src/net/fetch.js';
import { afterEach, describe, expect, test } from '@jest/globals';

import {
    ResponseBodyTooLargeError,
    createDisconnectAbortController,
    isAbortError,
    readResponseBuffer,
    readResponseJson,
    readResponseText,
} from '../../src/net/read-response-body.js';

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function closeServer(server) {
    return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
    });
}

describe('src/net/read-response-body', () => {
    /** @type {Array<() => Promise<void> | void>} */
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn();
        }
    });

    test('streams large responses well above 5 MiB without truncation under the default limit', async () => {
        // 8 MiB payload verifies no small 5 MiB cap exists and full content arrives intact.
        const payload = 'A'.repeat(8 * 1024 * 1024);
        const server = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(payload);
        });
        const port = await listen(server);
        cleanups.push(() => closeServer(server));

        const res = await fetch(`http://127.0.0.1:${port}/large`);
        const text = await readResponseText(res);
        expect(text.length).toBe(payload.length);
        expect(text).toBe(payload);
    });

    test('destroys stream immediately and throws ResponseBodyTooLargeError (502) without truncating when limit is exceeded', async () => {
        let serverClosedEarly = false;
        let chunksWritten = 0;
        let resolveServerClosed;
        const serverClosedPromise = new Promise((resolve) => {
            resolveServerClosed = resolve;
        });

        const server = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            const chunk = Buffer.alloc(16 * 1024, 'x');
            let stopped = false;

            const pumpNext = () => {
                if (stopped || res.destroyed || res.writableEnded) {
                    return;
                }
                chunksWritten += 1;
                const canContinue = res.write(chunk);
                if (chunksWritten >= 100) {
                    res.end();
                    return;
                }
                if (canContinue) {
                    setImmediate(pumpNext);
                } else {
                    res.once('drain', pumpNext);
                }
            };

            res.once('close', () => {
                stopped = true;
                res.off('drain', pumpNext);
                if (!res.writableEnded) {
                    serverClosedEarly = true;
                }
                resolveServerClosed();
            });

            pumpNext();
        });
        const port = await listen(server);
        cleanups.push(() => closeServer(server));

        const res = await fetch(`http://127.0.0.1:${port}/stream`);
        await expect(readResponseText(res, { maxBytes: 48 * 1024 })).rejects.toMatchObject({
            name: 'ResponseBodyTooLargeError',
            code: 'RESPONSE_BODY_TOO_LARGE',
            status: 502,
            statusCode: 502,
        });

        await serverClosedPromise;
        expect(serverClosedEarly).toBe(true);
        expect(chunksWritten).toBeLessThan(100);
    });

    test('aborts gzip decompression bomb once decompressed bytes cross maxBytes even when compressed Content-Length is tiny', async () => {
        // 512 KiB of zeroes compresses to < 1 KiB of gzip, well under a 64 KiB cap on wire.
        const rawUncompressed = Buffer.alloc(512 * 1024, 0x61);
        const compressed = zlib.gzipSync(rawUncompressed);
        expect(compressed.byteLength).toBeLessThan(8 * 1024);

        const server = http.createServer((_req, res) => {
            res.writeHead(200, {
                'Content-Type': 'text/plain; charset=utf-8',
                'Content-Encoding': 'gzip',
                'Content-Length': String(compressed.byteLength),
            });
            res.end(compressed);
        });
        const port = await listen(server);
        cleanups.push(() => closeServer(server));

        const res = await fetch(`http://127.0.0.1:${port}/bomb`);
        await expect(readResponseText(res, { maxBytes: 64 * 1024 })).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
    });

    test('rejects uncompressed responses immediately when declared Content-Length exceeds maxBytes', async () => {
        let destroyed = false;
        const body = new Readable({
            read() {
                this.push(Buffer.from('small'));
            },
        });
        body.on('close', () => { destroyed = true; });
        const streamResponse = {
            headers: new Map([['content-length', '1048576']]),
            body,
        };

        await expect(readResponseBuffer(streamResponse, { maxBytes: 1024 })).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
        expect(destroyed || body.destroyed).toBe(true);
    });

    test('supports Web ReadableStream bodies and cancels them immediately when oversized or aborted', async () => {
        let cancelledOversize = false;
        const oversizeWebStream = new ReadableStream({
            pull(controller) {
                controller.enqueue(new Uint8Array(8192));
            },
            cancel() {
                cancelledOversize = true;
            },
        });
        await expect(
            readResponseBuffer({ headers: new Headers(), body: oversizeWebStream }, { maxBytes: 10_000 }),
        ).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
        expect(cancelledOversize).toBe(true);

        let cancelledAbort = false;
        const slowWebStream = new ReadableStream({
            start() {},
            cancel() {
                cancelledAbort = true;
            },
        });
        const ac = new AbortController();
        const pending = readResponseText({ headers: new Headers(), body: slowWebStream }, { signal: ac.signal });
        ac.abort();
        const webAbortErr = await pending.catch(err => err);
        expect(isAbortError(webAbortErr)).toBe(true);
        expect(cancelledAbort).toBe(true);
    });

    test('handles standard Response, Node Readable, AsyncIterable, and empty null body while rejecting bodyless stubs', async () => {
        const nativeJsonRes = new Response(JSON.stringify({ hello: 'world' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
        await expect(readResponseJson(nativeJsonRes, { maxBytes: 1024 })).resolves.toEqual({ hello: 'world' });

        await expect(
            readResponseText(
                { headers: new Headers(), body: Readable.from([Buffer.from('x'.repeat(200), 'utf8')]) },
                { maxBytes: 100 },
            ),
        ).rejects.toBeInstanceOf(ResponseBodyTooLargeError);

        const asyncIterableBody = {
            async *[Symbol.asyncIterator]() {
                yield Buffer.from('{"ok":', 'utf8');
                yield Buffer.from('true}', 'utf8');
            },
        };
        await expect(readResponseJson({ headers: new Headers(), body: asyncIterableBody })).resolves.toEqual({ ok: true });

        const emptyRes = new Response(null, { status: 204 });
        const emptyBuf = await readResponseBuffer(emptyRes);
        expect(emptyBuf.byteLength).toBe(0);

        const ac = new AbortController();
        ac.abort();
        const abortErr = await readResponseBuffer(new Response('abc'), { signal: ac.signal }).catch(err => err);
        expect(isAbortError(abortErr)).toBe(true);

        await expect(readResponseJson({ json: async () => ({ hello: 'world' }) })).rejects.toThrow(TypeError);
        await expect(readResponseText({ text: async () => 'hello' })).rejects.toThrow(TypeError);
        await expect(readResponseBuffer({ arrayBuffer: async () => new ArrayBuffer(4) })).rejects.toThrow(TypeError);
    });

    test('createDisconnectAbortController aborts upstream streaming when the Express client disconnects mid-request', async () => {
        let upstreamAborted = false;
        let handlerSawAbort = false;
        let resolveUpstreamStarted;
        let resolveUpstreamClosed;
        const upstreamStarted = new Promise((resolve) => { resolveUpstreamStarted = resolve; });
        const upstreamClosed = new Promise((resolve) => { resolveUpstreamClosed = resolve; });

        const upstream = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.once('close', () => {
                if (!res.writableEnded) {
                    upstreamAborted = true;
                }
                resolveUpstreamClosed();
            });
            res.write('{"partial":', () => {
                resolveUpstreamStarted();
            });
        });
        const upstreamPort = await listen(upstream);
        cleanups.push(() => closeServer(upstream));

        let resolveRouteDone;
        const routeDone = new Promise((resolve) => { resolveRouteDone = resolve; });

        const app = express();
        app.get('/proxy', async (_req, res) => {
            const { signal, cleanup } = createDisconnectAbortController(res);
            try {
                const upstreamRes = await fetch(`http://127.0.0.1:${upstreamPort}/slow`, { signal });
                const data = await readResponseJson(upstreamRes, { signal });
                res.json(data);
            } catch (err) {
                if (signal.aborted || isAbortError(err)) {
                    handlerSawAbort = true;
                }
                if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                    res.status(499).end();
                }
            } finally {
                cleanup();
                resolveRouteDone();
            }
        });
        const appServer = http.createServer(app);
        const appPort = await listen(appServer);
        cleanups.push(() => closeServer(appServer));

        const clientReq = http.request({
            hostname: '127.0.0.1',
            port: appPort,
            path: '/proxy',
            method: 'GET',
        });
        clientReq.on('error', () => {});
        clientReq.end();

        await upstreamStarted;
        clientReq.destroy();
        await Promise.all([routeDone, upstreamClosed]);

        expect(handlerSawAbort).toBe(true);
        expect(upstreamAborted).toBe(true);
    });
});
