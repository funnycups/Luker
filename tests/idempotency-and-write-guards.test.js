import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';

import {
    IDEMPOTENCY_HEADER,
    DEFAULT_IDEMPOTENCY_TTL_MS,
    createIdempotencyMiddleware,
    clearIdempotencyStoreForHandle,
} from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { initStorage, setReadOnly } from '../src/storage/index.js';
import { isGatedPath, matchGatedRoute, setDirtyListener, syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';
import { getConfigFilePath, setConfigFilePath } from '../src/util/config.js';
import { createServerApp } from '../src/server/create-app.js';
import { QUOTA_ENFORCED_PATH_PREFIXES, enforceUserQuotaMiddleware, isQuotaEnforcedRequest, requireLoginMiddleware } from '../src/users.js';
import { router as groupsRouter } from '../src/endpoints/groups.js';
import { router as presetsRouter } from '../src/endpoints/presets.js';
import { router as themesRouter } from '../src/endpoints/themes.js';
import { router as quickRepliesRouter } from '../src/endpoints/quick-replies.js';
import { router as movingUIRouter } from '../src/endpoints/moving-ui.js';
import { router as charactersRouter } from '../src/endpoints/characters.js';
import { router as imagesRouter } from '../src/endpoints/images.js';
import { router as assetsRouter } from '../src/endpoints/assets.js';
import { diskCache } from '../src/characters/cache.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';

function listenOnLoopback(app) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                port: addr.port,
                close: () => new Promise(done => server.close(done)),
            });
        });
    });
}

function makeUserDirs(root) {
    const dirs = {
        root,
        thumbnails: path.join(root, 'thumbnails'),
        thumbnailsBg: path.join(root, 'thumbnails/bg'),
        thumbnailsAvatar: path.join(root, 'thumbnails/avatar'),
        thumbnailsPersona: path.join(root, 'thumbnails/persona'),
        worlds: path.join(root, 'worlds'),
        user: path.join(root, 'user'),
        avatars: path.join(root, 'User Avatars'),
        userImages: path.join(root, 'user/images'),
        groups: path.join(root, 'groups'),
        groupChats: path.join(root, 'group chats'),
        chats: path.join(root, 'chats'),
        characters: path.join(root, 'characters'),
        backgrounds: path.join(root, 'backgrounds'),
        novelAI_Settings: path.join(root, 'NovelAI Settings'),
        koboldAI_Settings: path.join(root, 'KoboldAI Settings'),
        openAI_Settings: path.join(root, 'OpenAI Settings'),
        textGen_Settings: path.join(root, 'TextGen Settings'),
        themes: path.join(root, 'themes'),
        movingUI: path.join(root, 'movingUI'),
        extensions: path.join(root, 'extensions'),
        instruct: path.join(root, 'instruct'),
        context: path.join(root, 'context'),
        quickreplies: path.join(root, 'QuickReplies'),
        assets: path.join(root, 'assets'),
        comfyWorkflows: path.join(root, 'user/workflows'),
        files: path.join(root, 'user/files'),
        vectors: path.join(root, 'vectors'),
        backups: path.join(root, 'backups'),
        sysprompt: path.join(root, 'sysprompt'),
        reasoning: path.join(root, 'reasoning'),
        cardApps: path.join(root, 'card-apps'),
        states: path.join(root, 'states'),
    };
    for (const dirPath of Object.values(dirs)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
    return dirs;
}

describe('idempotency middleware', () => {
    const cleanups = [];

    afterEach(async () => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            await fn();
        }
    });

    function buildIdempotentApp({ ttlMs, maxBytes, now, routes } = {}) {
        const mw = createIdempotencyMiddleware({ ttlMs, maxBytes, now });
        cleanups.push(() => mw.dispose?.());

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            const handle = req.get('x-test-handle') ?? 'alice';
            req.user = handle ? { profile: { handle }, directories: { root: `/tmp/${handle}` } } : undefined;
            next();
        });
        app.use(mw);
        if (routes) {
            routes(app);
        }
        return app;
    }

    test('exports expected header name and 10-minute default TTL', () => {
        expect(IDEMPOTENCY_HEADER).toBe('x-idempotency-key');
        expect(DEFAULT_IDEMPOTENCY_TTL_MS).toBe(10 * 60 * 1000);
    });

    test('passes requests without X-Idempotency-Key straight through on every call', async () => {
        let count = 0;
        const app = buildIdempotentApp({
            routes: (a) => {
                a.post('/api/test/action', (_req, res) => {
                    count += 1;
                    res.json({ count });
                });
            },
        });

        const r1 = await request(app).post('/api/test/action').send({}).expect(200);
        const r2 = await request(app).post('/api/test/action').send({}).expect(200);

        expect(r1.body).toEqual({ count: 1 });
        expect(r2.body).toEqual({ count: 2 });
        expect(count).toBe(2);
    });

    test.each([
        ['empty string', ''],
        ['whitespace only', '   '],
        ['embedded space', 'abc def'],
        ['tab character', 'abc\tdef'],
        ['over 128 characters', 'a'.repeat(129)],
    ])('rejects invalid X-Idempotency-Key (%s) over HTTP with 400 invalid_idempotency_key', async (_label, badKey) => {
        const handler = jest.fn((_req, res) => res.json({ ok: true }));
        const app = buildIdempotentApp({
            routes: a => a.post('/api/test/action', handler),
        });

        const res = await request(app)
            .post('/api/test/action')
            .set('X-Idempotency-Key', badKey)
            .send({})
            .expect(400);

        expect(res.body).toEqual({
            code: 'invalid_idempotency_key',
            error: expect.any(String),
        });
        expect(handler).not.toHaveBeenCalled();
    });

    test.each([
        ['control character', 'abc\x01def'],
        ['DEL character', 'abc\x7fdef'],
        ['non-ascii character', 'key-你好'],
        ['duplicate array header', ['key-1', 'key-2']],
    ])('rejects non-ASCII or control X-Idempotency-Key (%s) with 400 invalid_idempotency_key', async (_label, badKey) => {
        const mw = createIdempotencyMiddleware();
        cleanups.push(() => mw.dispose());
        const next = jest.fn();
        let statusCode;
        let jsonBody;
        const res = {
            status(code) {
                statusCode = code;
                return this;
            },
            json(payload) {
                jsonBody = payload;
                return this;
            },
        };

        await mw({ headers: { 'x-idempotency-key': badKey }, method: 'POST', originalUrl: '/api/test/action' }, res, next);
        expect(statusCode).toBe(400);
        expect(jsonBody).toEqual({
            code: 'invalid_idempotency_key',
            error: expect.any(String),
        });
        expect(next).not.toHaveBeenCalled();
    });

    test('coalesces concurrent duplicate requests and returns identical status, Content-Type, and body', async () => {
        let invocations = 0;
        let releaseHandler;
        const handlerEntered = new Promise((resolve) => {
            releaseHandler = resolve;
        });
        let proceedHandler;
        const gate = new Promise((resolve) => {
            proceedHandler = resolve;
        });

        const app = buildIdempotentApp({
            routes: (a) => {
                a.post('/api/characters/delete-batch', async (_req, res) => {
                    invocations += 1;
                    releaseHandler();
                    await gate;
                    res.status(200).json({ ok: true, deleted: [{ avatar: 'Alice.png' }] });
                });
            },
        });

        const { server, port, close } = await listenOnLoopback(app);
        cleanups.push(close);

        const req1 = request(server)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440000')
            .send({ avatars: ['Alice.png'] })
            .then(r => r);

        await handlerEntered;

        const req2 = request(`http://127.0.0.1:${port}`)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440000')
            .send({ avatars: ['Alice.png'] })
            .then(r => r);

        const req3 = request(`http://127.0.0.1:${port}`)
            .post('/api/characters/delete-batch')
            .set('X-Idempotency-Key', '550e8400-e29b-41d4-a716-446655440000')
            .send({ avatars: ['Alice.png'] })
            .then(r => r);

        // Give concurrent requests a turn to reach the middleware and coalesce behind req1.
        await new Promise(r => setTimeout(r, 25));
        expect(invocations).toBe(1);

        proceedHandler();
        const [res1, res2, res3] = await Promise.all([req1, req2, req3]);

        expect(invocations).toBe(1);
        for (const res of [res1, res2, res3]) {
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toMatch(/application\/json/);
            expect(res.body).toEqual({ ok: true, deleted: [{ avatar: 'Alice.png' }] });
        }
    });

    test('replays sequential retries for 2xx and deterministic 4xx responses while isolating query strings', async () => {
        const deletedEntities = new Set(['Alice.png']);
        let deleteCalls = 0;
        let notFoundCalls = 0;

        const app = buildIdempotentApp({
            routes: (a) => {
                a.post('/api/characters/delete-batch', (req, res) => {
                    deleteCalls += 1;
                    const target = req.body.avatars[0];
                    if (!deletedEntities.has(target)) {
                        return res.status(404).json({ code: 'not_found', error: 'Already deleted' });
                    }
                    deletedEntities.delete(target);
                    return res.status(200).json({ ok: true, deleted: [{ avatar: target }], query: req.query });
                });
                a.post('/api/missing-item', (_req, res) => {
                    notFoundCalls += 1;
                    return res.status(404).json({ code: 'not_found', item: 'Alice.png' });
                });
                a.post('/api/no-content', (_req, res) => {
                    res.sendStatus(204);
                });
                a.post('/api/binary', (_req, res) => {
                    res.status(200).type('application/octet-stream').send(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
                });
                a.post('/api/text', (_req, res) => {
                    res.status(201).type('text/plain').send('created-text');
                });
                a.post('/api/streamed', (_req, res) => {
                    res.status(200).type('text/plain');
                    res.write('chunk1-');
                    res.end('chunk2');
                });
                a.post('/api/writehead', (_req, res) => {
                    res.writeHead(201, { 'Content-Type': 'text/csv; charset=utf-8' });
                    res.end('col1,col2');
                });
            },
        });

        const deleteKey = 'delete-retry-key-1';
        const firstDelete = await request(app)
            .post('/api/characters/delete-batch?scope=primary')
            .set('X-Idempotency-Key', deleteKey)
            .send({ avatars: ['Alice.png'] })
            .expect(200);
        const retryDelete = await request(app)
            .post('/api/characters/delete-batch?scope=primary')
            .set('X-Idempotency-Key', deleteKey)
            .send({ avatars: ['Alice.png'] })
            .expect(200);

        expect(deleteCalls).toBe(1);
        expect(retryDelete.body).toEqual(firstDelete.body);
        expect(retryDelete.headers['content-type']).toBe(firstDelete.headers['content-type']);

        // A distinct query string does not collide with the cached `?scope=primary` snapshot.
        const distinctQueryRes = await request(app)
            .post('/api/characters/delete-batch?scope=secondary')
            .set('X-Idempotency-Key', deleteKey)
            .send({ avatars: ['Alice.png'] })
            .expect(404);
        expect(deleteCalls).toBe(2);
        expect(distinctQueryRes.body.code).toBe('not_found');

        const missingKey = 'missing-404-key-1';
        const firstMissing = await request(app)
            .post('/api/missing-item')
            .set('X-Idempotency-Key', missingKey)
            .send({ id: 'x1' })
            .expect(404);
        const retryMissing = await request(app)
            .post('/api/missing-item')
            .set('X-Idempotency-Key', missingKey)
            .send({ id: 'x1' })
            .expect(404);

        expect(notFoundCalls).toBe(1);
        expect(retryMissing.body).toEqual(firstMissing.body);
        expect(retryMissing.headers['content-type']).toBe(firstMissing.headers['content-type']);

        const noContent1 = await request(app).post('/api/no-content').set('X-Idempotency-Key', 'nocontent-1').expect(204);
        const noContent2 = await request(app).post('/api/no-content').set('X-Idempotency-Key', 'nocontent-1').expect(204);
        expect(noContent1.text).toBe('');
        expect(noContent2.text).toBe('');

        const bin1 = await request(app).post('/api/binary').set('X-Idempotency-Key', 'bin-1').expect(200);
        const bin2 = await request(app).post('/api/binary').set('X-Idempotency-Key', 'bin-1').expect(200);
        expect(bin1.headers['content-type']).toMatch(/application\/octet-stream/);
        expect(bin2.headers['content-type']).toBe(bin1.headers['content-type']);
        expect(Buffer.from(bin2.body)).toEqual(Buffer.from([0xde, 0xad, 0xbe, 0xef]));

        const txt1 = await request(app).post('/api/text').set('X-Idempotency-Key', 'txt-1').expect(201);
        const txt2 = await request(app).post('/api/text').set('X-Idempotency-Key', 'txt-1').expect(201);
        expect(txt1.text).toBe('created-text');
        expect(txt2.text).toBe('created-text');
        expect(txt2.headers['content-type']).toBe(txt1.headers['content-type']);

        const stream1 = await request(app).post('/api/streamed').set('X-Idempotency-Key', 'stream-1').expect(200);
        const stream2 = await request(app).post('/api/streamed').set('X-Idempotency-Key', 'stream-1').expect(200);
        expect(stream1.text).toBe('chunk1-chunk2');
        expect(stream2.text).toBe('chunk1-chunk2');
        expect(stream2.headers['content-type']).toBe(stream1.headers['content-type']);

        const wh1 = await request(app).post('/api/writehead').set('X-Idempotency-Key', 'writehead-1').expect(201);
        const wh2 = await request(app).post('/api/writehead').set('X-Idempotency-Key', 'writehead-1').expect(201);
        expect(wh1.text).toBe('col1,col2');
        expect(wh2.text).toBe('col1,col2');
        expect(wh2.headers['content-type']).toBe(wh1.headers['content-type']);
    });

    test('does not cache 5xx responses so subsequent retries re-execute (including concurrent 5xx coalescing)', async () => {
        let attempt = 0;
        let markEntered;
        const firstEntered = new Promise(resolve => { markEntered = resolve; });
        let proceedFirst;
        const firstGate = new Promise(resolve => { proceedFirst = resolve; });

        const app = buildIdempotentApp({
            routes: (a) => {
                a.post('/api/test/flaky', async (_req, res) => {
                    attempt += 1;
                    if (attempt === 1) {
                        markEntered();
                        await firstGate;
                        return res.status(503).json({ error: 'storage_read_only' });
                    }
                    return res.status(200).json({ ok: true, attempt });
                });
            },
        });

        const { server, port, close } = await listenOnLoopback(app);
        cleanups.push(close);

        const key = 'flaky-5xx-key';
        const c1 = request(server)
            .post('/api/test/flaky')
            .set('X-Idempotency-Key', key)
            .send({})
            .then(r => r);

        await firstEntered;

        const c2 = request(`http://127.0.0.1:${port}`)
            .post('/api/test/flaky')
            .set('X-Idempotency-Key', key)
            .send({})
            .then(r => r);

        await new Promise(r => setTimeout(r, 25));
        proceedFirst();
        const [r1, r2] = await Promise.all([c1, c2]);
        expect(attempt).toBe(1);
        expect(r1.status).toBe(503);
        expect(r2.status).toBe(503);
        expect(r1.body).toEqual({ error: 'storage_read_only' });
        expect(r2.body).toEqual({ error: 'storage_read_only' });

        const r3 = await request(`http://127.0.0.1:${port}`)
            .post('/api/test/flaky')
            .set('X-Idempotency-Key', key)
            .send({})
            .expect(200);
        expect(r3.body).toEqual({ ok: true, attempt: 2 });
        expect(attempt).toBe(2);
    });

    test('evicts in-flight entry if leader disconnects without completing so coalesced waiters and retries do not hang', async () => {
        let calls = 0;
        let markEntered;
        const entered = new Promise(resolve => { markEntered = resolve; });
        let finishSecond;
        const secondGate = new Promise(resolve => { finishSecond = resolve; });

        const app = buildIdempotentApp({
            routes: (a) => {
                a.post('/api/test/slow', async (_req, res) => {
                    calls += 1;
                    if (calls === 1) {
                        markEntered();
                        // Never responds before client aborts.
                        return;
                    }
                    await secondGate;
                    res.status(200).json({ ok: true, calls });
                });
            },
        });

        const { port, close } = await listenOnLoopback(app);
        cleanups.push(close);

        const key = 'abort-coalesce-key';
        const rawReq1 = http.request({
            host: '127.0.0.1',
            port,
            path: '/api/test/slow',
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-idempotency-key': key,
            },
        });
        rawReq1.on('error', () => {});
        rawReq1.end('{}');

        await entered;

        const waiterPromise = request(`http://127.0.0.1:${port}`)
            .post('/api/test/slow')
            .set('X-Idempotency-Key', key)
            .send({});

        await new Promise(r => setTimeout(r, 25));
        rawReq1.destroy();

        await new Promise(r => setTimeout(r, 25));
        finishSecond();

        const waiterRes = await waiterPromise.expect(200);
        expect(waiterRes.body).toEqual({ ok: true, calls: 2 });
        expect(calls).toBe(2);
    });

    test('isolates keys by handle, method, and path; expires entries after TTL; supports clearIdempotencyStoreForHandle', async () => {
        let currentTime = 1_000_000;
        let calls = 0;
        const app = buildIdempotentApp({
            ttlMs: 500,
            now: () => currentTime,
            routes: (a) => {
                a.post('/api/route-a', (req, res) => {
                    calls += 1;
                    res.json({ handle: req.user?.profile?.handle, path: '/api/route-a', calls });
                });
                a.put('/api/route-a', (req, res) => {
                    calls += 1;
                    res.json({ handle: req.user?.profile?.handle, method: 'PUT', calls });
                });
                a.post('/api/route-b', (req, res) => {
                    calls += 1;
                    res.json({ handle: req.user?.profile?.handle, path: '/api/route-b', calls });
                });
            },
        });

        const sharedKey = 'shared-key-1';
        const a1 = await request(app).post('/api/route-a').set('x-test-handle', 'alice').set('X-Idempotency-Key', sharedKey).expect(200);
        const a1Replay = await request(app).post('/api/route-a').set('x-test-handle', 'alice').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(a1Replay.body).toEqual(a1.body);

        currentTime += 300;
        const b1 = await request(app).post('/api/route-a').set('x-test-handle', 'bob').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(b1.body.calls).toBe(2);

        const putA = await request(app).put('/api/route-a').set('x-test-handle', 'alice').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(putA.body.calls).toBe(3);

        const postB = await request(app).post('/api/route-b').set('x-test-handle', 'alice').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(postB.body.calls).toBe(4);

        // Advancing past alice's TTL (t + 500) re-runs alice while bob (expires at t + 800) stays cached.
        currentTime += 200;
        const aAfterExpiry = await request(app).post('/api/route-a').set('x-test-handle', 'alice').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(aAfterExpiry.body.calls).toBe(5);

        // clearIdempotencyStoreForHandle clears only the specified handle.
        clearIdempotencyStoreForHandle('alice');
        const bobStillCached = await request(app).post('/api/route-a').set('x-test-handle', 'bob').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(bobStillCached.body.calls).toBe(2);

        const aliceCleared = await request(app).post('/api/route-a').set('x-test-handle', 'alice').set('X-Idempotency-Key', sharedKey).expect(200);
        expect(aliceCleared.body.calls).toBe(6);
    });

    test.each([408, 409, 413, 423, 429])('does not cache %i transient rejections so retries re-execute after recovery', async (guardStatus) => {
        let attempt = 0;
        const app = buildIdempotentApp({
            routes: (a) => {
                a.post('/api/test/guarded', (_req, res) => {
                    attempt += 1;
                    if (attempt === 1) {
                        return res.status(guardStatus).json({ error: `transient_${guardStatus}` });
                    }
                    return res.status(200).json({ ok: true, attempt });
                });
            },
        });

        const key = `transient-${guardStatus}-key`;
        const first = await request(app)
            .post('/api/test/guarded')
            .set('X-Idempotency-Key', key)
            .send({})
            .expect(guardStatus);
        expect(first.body).toEqual({ error: `transient_${guardStatus}` });

        const retry = await request(app)
            .post('/api/test/guarded')
            .set('X-Idempotency-Key', key)
            .send({})
            .expect(200);
        expect(retry.body).toEqual({ ok: true, attempt: 2 });
        expect(attempt).toBe(2);
    });

    test('rejects reused key with mismatched JSON or urlencoded payload with 422 idempotency_key_payload_mismatch without breaking multipart uploads in createServerApp', async () => {
        const defaultConfigPath = fileURLToPath(new URL('../default/config.yaml', import.meta.url));
        if (!getConfigFilePath()) {
            setConfigFilePath(defaultConfigPath);
        }
        const tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-idemp-mismatch-'));
        cleanups.push(() => fs.rmSync(tempDataRoot, { recursive: true, force: true }));

        let jsonCalls = 0;
        let formCalls = 0;
        let uploadCalls = 0;
        let releaseSlow;
        const slowEntered = new Promise(resolve => { releaseSlow = resolve; });
        let finishSlow;
        const slowGate = new Promise(resolve => { finishSlow = resolve; });

        const prevWarn = console.warn;
        console.warn = () => {};
        const factory = await createServerApp({
            cliArgs: {
                dataRoot: tempDataRoot,
                listen: false,
                basicAuthMode: false,
                whitelistMode: false,
                disableCsrf: true,
                enableCorsProxy: false,
            },
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: true,
            setupPrivateEndpointsImpl: (a) => {
                a.post('/api/test/json-echo', (req, res) => {
                    jsonCalls += 1;
                    res.status(200).json({ calls: jsonCalls, body: req.body });
                });
                a.post('/api/test/form-echo', (req, res) => {
                    formCalls += 1;
                    res.status(200).json({ calls: formCalls, body: req.body });
                });
                a.post('/api/test/slow-json', async (req, res) => {
                    releaseSlow();
                    await slowGate;
                    res.status(200).json({ ok: true, body: req.body });
                });
                a.post('/api/test/upload-file', (req, res) => {
                    uploadCalls += 1;
                    const size = req.file ? fs.statSync(req.file.path).size : 0;
                    if (req.file?.path) {
                        fs.rmSync(req.file.path, { force: true });
                    }
                    res.status(200).json({ uploadCalls, originalname: req.file?.originalname || '', size, field: req.body?.label || '' });
                });
            },
        }).finally(() => {
            console.warn = prevWarn;
        });
        cleanups.push(() => factory.dispose());

        // 1. JSON completed replay with identical payload (even different key insertion order) succeeds; different payload returns 422.
        const firstJson = await request(factory.app)
            .post('/api/test/json-echo')
            .set('X-Idempotency-Key', 'json-key-1')
            .send({ a: 1, b: 2 })
            .expect(200);
        expect(firstJson.body).toEqual({ calls: 1, body: { a: 1, b: 2 } });

        const replaySameJson = await request(factory.app)
            .post('/api/test/json-echo')
            .set('X-Idempotency-Key', 'json-key-1')
            .set('Content-Type', 'application/json')
            .send('{"b":2,"a":1}')
            .expect(200);
        expect(replaySameJson.body).toEqual(firstJson.body);
        expect(jsonCalls).toBe(1);

        const mismatchJson = await request(factory.app)
            .post('/api/test/json-echo')
            .set('X-Idempotency-Key', 'json-key-1')
            .send({ a: 1, b: 999 })
            .expect(422);
        expect(mismatchJson.body).toEqual({
            code: 'idempotency_key_payload_mismatch',
            error: expect.any(String),
        });
        expect(jsonCalls).toBe(1);

        // 2. Urlencoded form completed replay & payload mismatch.
        await request(factory.app)
            .post('/api/test/form-echo')
            .set('X-Idempotency-Key', 'form-key-1')
            .type('form')
            .send({ target: 'alpha' })
            .expect(200);
        const formMismatch = await request(factory.app)
            .post('/api/test/form-echo')
            .set('X-Idempotency-Key', 'form-key-1')
            .type('form')
            .send({ target: 'beta' })
            .expect(422);
        expect(formMismatch.body.code).toBe('idempotency_key_payload_mismatch');
        expect(formCalls).toBe(1);

        // 3. Concurrent in-flight payload mismatch returns 422 without disturbing the leader.
        const { server, port, close } = await listenOnLoopback(factory.app);
        cleanups.push(close);
        const leaderReq = request(server)
            .post('/api/test/slow-json')
            .set('X-Idempotency-Key', 'inflight-key-1')
            .send({ target: 'leader' })
            .then(r => r);
        await slowEntered;

        const inflightMismatch = await request(`http://127.0.0.1:${port}`)
            .post('/api/test/slow-json')
            .set('X-Idempotency-Key', 'inflight-key-1')
            .send({ target: 'intruder' })
            .expect(422);
        expect(inflightMismatch.body.code).toBe('idempotency_key_payload_mismatch');

        finishSlow();
        const leaderRes = await leaderReq;
        expect(leaderRes.status).toBe(200);
        expect(leaderRes.body).toEqual({ ok: true, body: { target: 'leader' } });

        // 4. Multipart upload stream reaches multer intact without stream consumption corruption.
        const up1 = await request(factory.app)
            .post('/api/test/upload-file')
            .set('X-Idempotency-Key', 'multipart-key-1')
            .field('label', 'card')
            .attach('avatar', Buffer.from('hello-multipart-bytes', 'utf8'), 'card.png')
            .expect(200);
        expect(up1.body).toEqual({
            uploadCalls: 1,
            originalname: 'card.png',
            size: Buffer.byteLength('hello-multipart-bytes'),
            field: 'card',
        });
    });

    test('evicts oldest completed snapshots by LRU byte budget while keeping MRU snapshots cached', async () => {
        let calls = 0;
        const app = buildIdempotentApp({
            maxBytes: 2400,
            routes: (a) => {
                a.post('/api/test/blob', (req, res) => {
                    calls += 1;
                    res.status(200).json({ calls, pad: 'x'.repeat(450), tag: req.body?.tag });
                });
            },
        });

        await request(app).post('/api/test/blob').set('X-Idempotency-Key', 'lru-k1').send({ tag: '1' }).expect(200);
        await request(app).post('/api/test/blob').set('X-Idempotency-Key', 'lru-k2').send({ tag: '2' }).expect(200);
        expect(calls).toBe(2);

        // Touch lru-k1 so lru-k2 becomes least-recently-used.
        const touchK1 = await request(app).post('/api/test/blob').set('X-Idempotency-Key', 'lru-k1').send({ tag: '1' }).expect(200);
        expect(touchK1.body.calls).toBe(1);
        expect(calls).toBe(2);

        // Inserting lru-k3 exceeds the 1800-byte budget and evicts lru-k2 (oldest) while keeping lru-k1.
        await request(app).post('/api/test/blob').set('X-Idempotency-Key', 'lru-k3').send({ tag: '3' }).expect(200);
        expect(calls).toBe(3);

        const k1StillCached = await request(app).post('/api/test/blob').set('X-Idempotency-Key', 'lru-k1').send({ tag: '1' }).expect(200);
        expect(k1StillCached.body.calls).toBe(1);

        const k2Evicted = await request(app).post('/api/test/blob').set('X-Idempotency-Key', 'lru-k2').send({ tag: '2' }).expect(200);
        expect(k2Evicted.body.calls).toBe(4);
    });

    test('cached 2xx replay succeeds under over-quota guard and triggers zero sync dirty notifications; createServerApp mounts idempotency first', async () => {
        const defaultConfigPath = fileURLToPath(new URL('../default/config.yaml', import.meta.url));
        if (!getConfigFilePath()) {
            setConfigFilePath(defaultConfigPath);
        }
        const tempDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-idemp-app-'));
        cleanups.push(() => fs.rmSync(tempDataRoot, { recursive: true, force: true }));
        const prevWarn = console.warn;
        console.warn = () => {};
        const factory = await createServerApp({
            cliArgs: {
                dataRoot: tempDataRoot,
                listen: false,
                basicAuthMode: false,
                whitelistMode: false,
                disableCsrf: true,
                enableCorsProxy: false,
            },
            dataRoot: tempDataRoot,
            configureLanListener: false,
            mountPrivateEndpoints: false,
        }).finally(() => {
            console.warn = prevWarn;
        });
        try {
            const stack = factory.app._router.stack;
            const loginPos = stack.findIndex(layer => layer.handle === requireLoginMiddleware);
            const idempPos = stack.findIndex(layer => layer.handle === factory.idempotencyMiddleware);
            const quotaPos = stack.findIndex(layer => layer.handle === enforceUserQuotaMiddleware);
            const gatePos = stack.findIndex(layer => layer.name === 'syncWriteGate');
            expect(loginPos).toBeGreaterThan(-1);
            expect(idempPos).toBeGreaterThan(loginPos);
            expect(quotaPos).toBeGreaterThan(idempPos);
            expect(gatePos).toBeGreaterThan(quotaPos);
        } finally {
            factory.dispose();
        }

        const mw = createIdempotencyMiddleware();
        cleanups.push(() => mw.dispose());
        cleanups.push(() => setDirtyListener(null));

        const dirtyEvents = [];
        setDirtyListener((info) => {
            dirtyEvents.push(info);
        });

        let overQuota = false;
        let handlerCalls = 0;
        const userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-idemp-quota-'));
        cleanups.push(() => fs.rmSync(userRoot, { recursive: true, force: true }));

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'alice' }, directories: { root: userRoot } };
            next();
        });
        app.use(mw);
        app.use((_req, res, next) => {
            if (overQuota) {
                return res.status(413).json({ error: 'Storage quota exceeded.' });
            }
            return next();
        });
        app.use(syncWriteGateMiddleware());
        app.post('/api/presets/save', (_req, res) => {
            handlerCalls += 1;
            res.status(200).json({ ok: true, calls: handlerCalls });
        });

        const key = 'quota-dirty-replay-key';
        const first = await request(app)
            .post('/api/presets/save')
            .set('X-Idempotency-Key', key)
            .send({ name: 'P1' })
            .expect(200);
        expect(first.body).toEqual({ ok: true, calls: 1 });
        expect(dirtyEvents).toHaveLength(1);

        // User is now over quota: brand-new request receives 413, but replay of completed key returns cached 200 with zero extra dirty notifications.
        overQuota = true;
        await request(app)
            .post('/api/presets/save')
            .set('X-Idempotency-Key', 'brand-new-over-quota-key')
            .send({ name: 'P2' })
            .expect(413);

        const replay = await request(app)
            .post('/api/presets/save')
            .set('X-Idempotency-Key', key)
            .send({ name: 'P1' })
            .expect(200);
        expect(replay.body).toEqual({ ok: true, calls: 1 });
        expect(handlerCalls).toBe(1);
        expect(dirtyEvents).toHaveLength(1);

        // After quota clears, retrying the key that got 413 re-executes normally (413 was not cached).
        overQuota = false;
        const recovered = await request(app)
            .post('/api/presets/save')
            .set('X-Idempotency-Key', 'brand-new-over-quota-key')
            .send({ name: 'P2' })
            .expect(200);
        expect(recovered.body).toEqual({ ok: true, calls: 2 });
        expect(dirtyEvents).toHaveLength(2);
    });
});

describe('StorageReadOnlyError propagation across write endpoints', () => {
    let tempRoot;

    beforeEach(async () => {
        setReadOnly(false);
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-readonly-endpoints-'));
        const directories = makeUserDirs(tempRoot);
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => directories,
        });
    });

    afterEach(() => {
        setReadOnly(false);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    afterAll(() => {
        diskCache.dispose();
    });

    function seedCharacterPng(charactersDir, avatarFile, name) {
        const seedPng = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
        const seedBuffer = fs.readFileSync(seedPng);
        const payload = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            name,
            description: `Seed ${name}`,
            data: { name, description: `Seed ${name}`, extensions: {} },
        };
        fs.writeFileSync(path.join(charactersDir, avatarFile), writeCardChunk(seedBuffer, JSON.stringify(payload)));
    }

    function buildEndpointApp({ onUpload } = {}) {
        const directories = makeUserDirs(tempRoot);
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'alice', admin: true },
                directories,
            };
            onUpload?.(req);
            next();
        });
        app.use(syncWriteGateMiddleware());
        app.use(createIdempotencyMiddleware());
        app.use('/api/groups', groupsRouter);
        app.use('/api/presets', presetsRouter);
        app.use('/api/themes', themesRouter);
        app.use('/api/quick-replies', quickRepliesRouter);
        app.use('/api/moving-ui', movingUIRouter);
        app.use('/api/characters', charactersRouter);
        app.use('/api/images', imagesRouter);
        app.use('/api/assets', assetsRouter);
        app.use(storageErrorHandler);
        return app;
    }

    test('propagates StorageReadOnlyError as 503 storage_read_only without breaking legacy error responses', async () => {
        const app = buildEndpointApp();

        // Seed records needed by routes that verify existence before mutating.
        await request(app).post('/api/presets/save').send({ apiId: 'openai', name: 'P1', preset: { temperature: 1 } }).expect(200);
        await request(app).post('/api/presets/save').send({ apiId: 'openai', name: 'P2', preset: { temperature: 0.5 } }).expect(200);
        await request(app).post('/api/presets/state/patch').send({ apiId: 'openai', name: 'P1', namespace: 'ns1', operation: { op: 'add', path: '/x', value: 1 } }).expect(200);
        await request(app).post('/api/presets/state/patch').send({ apiId: 'openai', name: 'P2', namespace: 'ns1', operation: { op: 'add', path: '/x', value: 2 } }).expect(200);
        await request(app).post('/api/themes/save').send({ name: 'CustomTheme', main_text_color: '#ffffff' }).expect(200);
        await request(app).post('/api/quick-replies/save').send({ name: 'QR1', qrList: [] }).expect(200);
        await request(app).post('/api/moving-ui/save').send({ name: 'MUI1', layout: {} }).expect(200);

        // Verify legacy non-readonly error statuses and bodies remain unchanged.
        const missingPresetPatch = await request(app)
            .post('/api/presets/patch')
            .send({ apiId: 'openai', name: 'MissingPreset', operation: { op: 'replace', path: '/temperature', value: 0.2 } })
            .expect(404);
        expect(missingPresetPatch.body).toEqual({ error: 'Preset file not found.' });

        const stateCollision = await request(app)
            .post('/api/presets/state/rename')
            .send({ apiId: 'openai', oldName: 'P1', newName: 'P2' })
            .expect(409);
        expect(stateCollision.body).toEqual({ error: 'Preset state rename collision.' });

        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await request(app).post('/api/themes/delete').send({ name: 'MissingTheme' }).expect(404);
        } finally {
            errSpy.mockRestore();
        }
        await request(app).post('/api/presets/delete').send({ apiId: 'openai', name: 'MissingPreset' }).expect(404);

        // Enable read-only mode: every write route across all five routers must return 503 storage_read_only.
        setReadOnly(true);

        const writeCases = [
            ['/api/groups/create', { name: 'G1' }],
            ['/api/groups/edit', { id: 'g1', name: 'G1-edited' }],
            ['/api/groups/delete', { id: 'g1' }],
            ['/api/presets/save', { apiId: 'openai', name: 'P3', preset: { temperature: 1 } }],
            ['/api/presets/patch', { apiId: 'openai', name: 'P1', operation: { op: 'replace', path: '/temperature', value: 0.7 } }],
            ['/api/presets/delete', { apiId: 'openai', name: 'P1' }],
            ['/api/presets/state/patch', { apiId: 'openai', name: 'P1', namespace: 'ns1', operation: { op: 'add', path: '/y', value: 2 } }],
            ['/api/presets/state/delete', { apiId: 'openai', name: 'P1', namespace: 'ns1' }],
            ['/api/presets/state/delete-all', { apiId: 'openai', name: 'P1' }],
            ['/api/presets/state/rename', { apiId: 'openai', oldName: 'P1', newName: 'P3' }],
            ['/api/themes/save', { name: 'CustomTheme2', main_text_color: '#000000' }],
            ['/api/themes/patch', { name: 'CustomTheme', patch: { main_text_color: '#111111' } }],
            ['/api/themes/delete', { name: 'CustomTheme' }],
            ['/api/quick-replies/save', { name: 'QR2', qrList: [] }],
            ['/api/quick-replies/delete', { name: 'QR1' }],
            ['/api/moving-ui/save', { name: 'MUI2', layout: {} }],
        ];

        for (const [routePath, payload] of writeCases) {
            const res = await request(app).post(routePath).send(payload);
            expect({ routePath, status: res.status, error: res.body?.error }).toEqual({
                routePath,
                status: 503,
                error: 'storage_read_only',
            });
        }
    });

    test('legacy character write routes propagate StorageReadOnlyError as 503 while preserving legacy non-readonly error statuses', async () => {
        const directories = makeUserDirs(tempRoot);
        const uploadDir = path.join(tempRoot, 'uploads');
        fs.mkdirSync(uploadDir, { recursive: true });
        const seedPng = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
        let nextUploadedFile = null;

        const app = buildEndpointApp({
            onUpload: (req) => {
                if (nextUploadedFile) {
                    req.file = nextUploadedFile;
                    nextUploadedFile = null;
                }
            },
        });

        seedCharacterPng(directories.characters, 'Alice.png', 'Alice');

        // Verify legacy non-readonly error statuses stay unchanged.
        await request(app).post('/api/characters/rename').send({ avatar_url: 'Missing.png', new_name: 'Other' }).expect(404);
        await request(app).post('/api/characters/duplicate').send({ avatar_url: 'Missing.png' }).expect(404);
        await request(app).post('/api/characters/delete').send({ avatar_url: 'Missing.png' }).expect(400);
        await request(app).post('/api/characters/state/set').send({ avatar_url: 'Missing.png', namespace: 'ns', data: {} }).expect(404);

        setReadOnly(true);

        const jsonWriteCases = [
            ['/api/characters/create', { ch_name: 'CreatedRO', file_name: 'CreatedRO' }],
            ['/api/characters/rename', { avatar_url: 'Alice.png', new_name: 'AliceRO' }],
            ['/api/characters/patch', { avatar_url: 'Alice.png', operations: [{ op: 'replace', path: '/data/description', value: 'x' }] }],
            ['/api/characters/edit', { avatar_url: 'Alice.png', ch_name: 'Alice' }],
            ['/api/characters/edit-attribute', { avatar_url: 'Alice.png', ch_name: 'Alice', field: 'description', value: 'Updated' }],
            ['/api/characters/delete', { avatar_url: 'Alice.png' }],
            ['/api/characters/duplicate', { avatar_url: 'Alice.png' }],
            ['/api/characters/state/set', { avatar_url: 'Alice.png', namespace: 'ns', data: { x: 1 } }],
            ['/api/characters/state/patch', { avatar_url: 'Alice.png', namespace: 'ns', operation: { op: 'add', path: '/x', value: 1 } }],
            ['/api/characters/state/delete', { avatar_url: 'Alice.png', namespace: 'ns' }],
        ];

        for (const [routePath, payload] of jsonWriteCases) {
            const res = await request(app).post(routePath).send(payload);
            expect({ routePath, status: res.status, error: res.body?.error }).toEqual({
                routePath,
                status: 503,
                error: 'storage_read_only',
            });
        }

        fs.copyFileSync(seedPng, path.join(uploadDir, 'avatar-up.png'));
        nextUploadedFile = { destination: uploadDir, filename: 'avatar-up.png' };
        const editAvatarRes = await request(app).post('/api/characters/edit-avatar').send({ avatar_url: 'Alice.png' });
        expect({ routePath: '/api/characters/edit-avatar', status: editAvatarRes.status, error: editAvatarRes.body?.error }).toEqual({
            routePath: '/api/characters/edit-avatar',
            status: 503,
            error: 'storage_read_only',
        });

        fs.copyFileSync(seedPng, path.join(uploadDir, 'import-up.png'));
        nextUploadedFile = { destination: uploadDir, filename: 'import-up.png' };
        const importRes = await request(app).post('/api/characters/import').send({ file_type: 'png' });
        expect({ routePath: '/api/characters/import', status: importRes.status, error: importRes.body?.error }).toEqual({
            routePath: '/api/characters/import',
            status: 503,
            error: 'storage_read_only',
        });
    });

    test('images and assets routes enforce assertWritable on writes, skip lazy mkdir on reads when read-only, and block symlink escapes in /api/images/delete', async () => {
        const app = buildEndpointApp();
        const userImagesDir = path.join(tempRoot, 'user/images');
        const assetsDir = path.join(tempRoot, 'assets');

        // Seed regular file and symlink attacks for POST /api/images/delete
        const outsideSecret = path.join(tempRoot, 'outside-secret.png');
        fs.writeFileSync(outsideSecret, 'outside-secret-data');

        const outsideDir = path.join(tempRoot, 'outside-dir');
        fs.mkdirSync(outsideDir, { recursive: true });
        const outsideNestedFile = path.join(outsideDir, 'nested-secret.png');
        fs.writeFileSync(outsideNestedFile, 'nested-outside-data');

        fs.mkdirSync(path.join(userImagesDir, 'Alice'), { recursive: true });
        const legitImage = path.join(userImagesDir, 'Alice', 'legit.png');
        fs.writeFileSync(legitImage, 'legit-image');

        const directSymlink = path.join(userImagesDir, 'direct-escape.png');
        fs.symlinkSync(outsideSecret, directSymlink);

        const dirSymlink = path.join(userImagesDir, 'escaped-folder');
        fs.symlinkSync(outsideDir, dirSymlink);

        // Direct symlink must be rejected with 400 and never unlink target
        await request(app)
            .post('/api/images/delete')
            .send({ path: 'user/images/direct-escape.png' })
            .expect(400);
        expect(fs.existsSync(outsideSecret)).toBe(true);

        // Regular file reached via symlinked parent directory inside user/images must be rejected with 400
        await request(app)
            .post('/api/images/delete')
            .send({ path: 'user/images/escaped-folder/nested-secret.png' })
            .expect(400);
        expect(fs.existsSync(outsideNestedFile)).toBe(true);

        // Genuine regular file inside user/images deletes cleanly with 200
        await request(app)
            .post('/api/images/delete')
            .send({ path: 'user/images/Alice/legit.png' })
            .expect(200);
        expect(fs.existsSync(legitImage)).toBe(false);

        // Remove userImages and asset category subdirectories to verify read-only mode does NOT lazily create them
        fs.rmSync(userImagesDir, { recursive: true, force: true });
        fs.rmSync(assetsDir, { recursive: true, force: true });
        fs.mkdirSync(assetsDir, { recursive: true });

        setReadOnly(true);

        const mediaWriteCases = [
            ['/api/images/upload', { image: Buffer.from('x').toString('base64'), format: 'png', ch_name: 'Alice' }],
            ['/api/images/delete', { path: 'user/images/Alice/any.png' }],
            ['/api/images/copy', { paths: ['user/images/Alice/any.png'] }],
            ['/api/images/delete-batch', { paths: ['user/images/_ai_attachments/any.png'] }],
            ['/api/assets/download', { url: 'https://127.0.0.1/bgm.mp3', category: 'bgm', filename: 'bgm.mp3' }],
            ['/api/assets/delete', { category: 'bgm', filename: 'bgm.mp3' }],
        ];

        for (const [routePath, payload] of mediaWriteCases) {
            const res = await request(app).post(routePath).send(payload);
            expect({ routePath, status: res.status, error: res.body?.error }).toEqual({
                routePath,
                status: 503,
                error: 'storage_read_only',
            });
        }

        const listRes = await request(app).post('/api/images/list').send({ folder: 'NewGalleryFolder' }).expect(200);
        expect(listRes.body).toEqual([]);
        expect(fs.existsSync(path.join(userImagesDir, 'NewGalleryFolder'))).toBe(false);

        const foldersRes = await request(app).post('/api/images/folders').send({}).expect(200);
        expect(foldersRes.body).toEqual([]);
        expect(fs.existsSync(userImagesDir)).toBe(false);

        const assetsGetRes = await request(app).post('/api/assets/get').send({}).expect(200);
        expect(assetsGetRes.body).toEqual({});
        expect(fs.existsSync(path.join(assetsDir, 'bgm'))).toBe(false);
    });
});

describe('GATED_ROUTES and QUOTA_ENFORCED_PATH_PREFIXES coverage', () => {
    test.each([
        '/api/trash/restore',
        '/api/characters/delete-batch',
        '/api/characters/rename-atomic',
        '/api/characters/batch-favorite',
        '/api/characters/batch-duplicate',
        '/api/chats/delete-atomic',
        '/api/chats/group/delete-atomic',
        '/api/chats/rename-atomic',
        '/api/chats/branch',
        '/api/chats/convert-to-group',
        '/api/groups/delete-atomic',
        '/api/worldinfo/rename',
        '/api/worldinfo/delete-batch',
        '/api/presets/rename',
        '/api/presets/delete-batch',
        '/api/presets/import-url',
        '/api/themes/delete-batch',
        '/api/images/copy',
        '/api/images/delete-batch',
        '/api/avatars/copy',
        '/api/backgrounds/copy',
        '/api/files/delete-batch',
        '/api/sd/character-sources/save',
    ])('isGatedPath returns true for %s', (routePath) => {
        expect(isGatedPath(routePath)).toBe(true);
        expect(isGatedPath(`${routePath}/`)).toBe(true);
    });

    test('assigns dirty: true to disk-mutating new routes and leaves /api/trash/commit ungated', () => {
        expect(isGatedPath('/api/trash/commit')).toBe(false);
        expect(matchGatedRoute('/api/trash/restore')?.dirty).toBe(true);
        expect(matchGatedRoute('/api/characters/delete-batch')?.dirty).toBe(true);
        expect(matchGatedRoute('/api/chats/branch')?.dirty).toBe(true);
        expect(matchGatedRoute('/api/images/copy')?.dirty).toBe(true);
    });

    test('QUOTA_ENFORCED_PATH_PREFIXES covers creation, copy, branch, convert, and missed write routes without blocking deletes', () => {
        expect(Array.isArray(QUOTA_ENFORCED_PATH_PREFIXES)).toBe(true);
        const quotaCheckedPaths = [
            '/api/characters/batch-duplicate',
            '/api/chats/branch',
            '/api/chats/convert-to-group',
            '/api/avatars/copy',
            '/api/backgrounds/copy',
            '/api/images/copy',
            '/api/presets/save',
            '/api/presets/patch',
            '/api/themes/save',
            '/api/themes/patch',
            '/api/quick-replies/save',
            '/api/moving-ui/save',
            '/api/sysprompt/save',
            '/api/instruct/save',
            '/api/context/save',
            '/api/reasoning/save',
            '/api/sprites/upload',
            '/api/sprites/upload-zip',
            '/api/sd/character-sources/fetch-image',
            '/api/sd/character-sources/promote-local-image',
            '/api/sd/comfy/save-workflow',
            '/api/vector/insert',
            '/api/secrets/write',
            '/api/skills/workbench',
            '/api/skills/workbench/my-skill/file/write',
            '/api/skills/orch-preset',
            '/api/skills/orch-preset%2Fspec%2FMyPreset',
            '/api/skills/orch-preset%2Fspec%2FMyPreset/my-skill/file/write',
            '/api/users/me/settings/save',
            '/api/settings/make-snapshot',
        ];
        for (const p of quotaCheckedPaths) {
            expect(isQuotaEnforcedRequest({ method: 'POST', path: p })).toBe(true);
        }

        const quotaExemptPaths = [
            '/api/characters/delete-batch',
            '/api/chats/delete-atomic',
            '/api/chats/group/delete-atomic',
            '/api/groups/delete-atomic',
            '/api/worldinfo/delete-batch',
            '/api/presets/delete-batch',
            '/api/themes/delete-batch',
            '/api/files/delete-batch',
            '/api/images/delete-batch',
            '/api/trash/restore',
            '/api/trash/commit',
        ];
        for (const p of quotaExemptPaths) {
            expect(isQuotaEnforcedRequest({ method: 'POST', path: p })).toBe(false);
        }
    });
});
