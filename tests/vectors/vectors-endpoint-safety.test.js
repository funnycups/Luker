// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';

import { router as vectorsRouter } from '../../src/endpoints/vectors.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';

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
    return new Promise((resolve, reject) => {
        if (!server) return resolve();
        server.close(err => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
    });
}

describe('Vectors endpoint non-destructive error handling and storage write gates', () => {
    let tempRoot;
    let dirs;
    /** @type {http.Server} */
    let htmlUpstream;
    let htmlUpstreamUrl;

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'vec-safety-user' },
                directories: dirs,
            };
            next();
        });
        app.use('/api/vector', vectorsRouter);
        app.use(storageErrorHandler);
        return app;
    }

    beforeAll(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vec-safety-'));
        dirs = {
            root: tempRoot,
            vectors: path.join(tempRoot, 'vectors'),
            backups: path.join(tempRoot, 'backups'),
        };
        fs.mkdirSync(dirs.vectors, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        htmlUpstream = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html><body>Bad Gateway HTML</body></html>');
        });
        const port = await listen(htmlUpstream);
        htmlUpstreamUrl = `http://127.0.0.1:${port}`;
    });

    afterEach(() => {
        setReadOnly(false);
    });

    afterAll(async () => {
        setReadOnly(false);
        await closeServer(htmlUpstream);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('upstream non-JSON HTML returns 502 UpstreamVectorError and preserves existing local vector index', async () => {
        const collectionId = 'preserve-me';
        const indexDir = path.join(dirs.vectors, 'openai', collectionId, 'text-embedding-3-small');
        fs.mkdirSync(indexDir, { recursive: true });
        const indexFile = path.join(indexDir, 'index.json');
        const originalContent = JSON.stringify({ version: 1, metadata_config: {}, items: [] });
        fs.writeFileSync(indexFile, originalContent, 'utf8');

        const res = await request(makeApp())
            .post('/api/vector/query')
            .send({
                collectionId,
                searchText: 'hello',
                source: 'openai',
                model: 'text-embedding-3-small',
                reverse_proxy: `${htmlUpstreamUrl}/v1`,
                proxy_password: 'test-password',
            });

        expect(res.status).toBe(502);
        expect(res.body).toMatchObject({
            code: 'upstream_invalid_json',
            source: 'openai',
            upstreamStatus: 200,
        });
        expect(fs.existsSync(indexFile)).toBe(true);
        expect(fs.readFileSync(indexFile, 'utf8')).toBe(originalContent);
    });

    test('corrupted local index.json reports actionable error without deleting index', async () => {
        const collectionId = 'corrupt-local-col';
        const indexDir = path.join(dirs.vectors, 'openai', collectionId, 'text-embedding-3-small');
        fs.mkdirSync(indexDir, { recursive: true });
        const indexFile = path.join(indexDir, 'index.json');
        fs.writeFileSync(indexFile, '{not valid json', 'utf8');

        const res = await request(makeApp())
            .post('/api/vector/list')
            .send({
                collectionId,
                source: 'openai',
                model: 'text-embedding-3-small',
            });

        expect(res.status).toBe(500);
        expect(res.body.error).toMatch(new RegExp(`Vector index corrupted at ${collectionId}:`));
        expect(fs.existsSync(indexFile)).toBe(true);
        expect(fs.readFileSync(indexFile, 'utf8')).toBe('{not valid json');
    });

    test('read-only mode blocks /insert, /delete, /purge, and /purge-all with HTTP 503', async () => {
        const collectionId = 'ro-col';
        const indexDir = path.join(dirs.vectors, 'openai', collectionId);
        fs.mkdirSync(indexDir, { recursive: true });
        const marker = path.join(indexDir, 'marker.txt');
        fs.writeFileSync(marker, 'keep', 'utf8');

        setReadOnly(true);

        const insertRes = await request(makeApp())
            .post('/api/vector/insert')
            .send({
                collectionId,
                source: 'webllm',
                items: [{ hash: 1, text: 'a', index: 0 }],
                embeddings: { a: [0.1, 0.2] },
            });
        expect(insertRes.status).toBe(503);
        expect(insertRes.body).toMatchObject({ error: 'storage_read_only' });

        const deleteRes = await request(makeApp())
            .post('/api/vector/delete')
            .send({ collectionId, source: 'openai', hashes: [1] });
        expect(deleteRes.status).toBe(503);
        expect(deleteRes.body).toMatchObject({ error: 'storage_read_only' });

        const purgeRes = await request(makeApp())
            .post('/api/vector/purge')
            .send({ collectionId });
        expect(purgeRes.status).toBe(503);
        expect(purgeRes.body).toMatchObject({ error: 'storage_read_only' });

        const purgeAllRes = await request(makeApp())
            .post('/api/vector/purge-all')
            .send({});
        expect(purgeAllRes.status).toBe(503);
        expect(purgeAllRes.body).toMatchObject({ error: 'storage_read_only' });

        expect(fs.existsSync(marker)).toBe(true);
    });
});
