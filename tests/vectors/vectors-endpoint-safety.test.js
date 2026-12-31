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

    test('corrupted local index.json and index.lvec report actionable errors without deleting files', async () => {
        const app = makeApp();
        const collectionId = 'corrupt-local-col';
        const indexDir = path.join(dirs.vectors, 'openai', collectionId, 'text-embedding-3-small');
        fs.mkdirSync(indexDir, { recursive: true });
        const indexFile = path.join(indexDir, 'index.json');
        fs.writeFileSync(indexFile, '{not valid json', 'utf8');

        const res = await request(app)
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

        const lvecId = 'corrupt-lvec-col';
        await request(app)
            .post('/api/vector/insert')
            .send({
                collectionId: lvecId,
                source: 'webllm',
                items: [{ hash: 9, text: 'hello', index: 0 }],
                embeddings: { hello: [1, 0, 0] },
            })
            .expect(200);
        const lvecFile = path.join(dirs.vectors, 'webllm', lvecId, 'index.lvec');
        const rawBytes = fs.readFileSync(lvecFile);
        rawBytes[64] ^= 0x55;
        fs.writeFileSync(lvecFile, rawBytes);

        const lvecRes = await request(app)
            .post('/api/vector/list')
            .send({ collectionId: lvecId, source: 'webllm' })
            .expect(500);
        expect(lvecRes.body.error).toMatch(new RegExp(`Vector index corrupted at ${lvecId}:`));
        expect(fs.existsSync(lvecFile)).toBe(true);
    });

    test('in-flight /insert does not resurrect a collection purged while embeddings were awaiting upstream', async () => {
        let notifyEmbedArrived;
        const embedArrived = new Promise((resolve) => {
            notifyEmbedArrived = resolve;
        });
        let releaseEmbed;
        const allowEmbedFinish = new Promise((resolve) => {
            releaseEmbed = resolve;
        });

        const gatedEmbedServer = http.createServer(async (_req, res) => {
            notifyEmbedArrived();
            await allowEmbedFinish;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                data: [{ index: 0, embedding: [1, 0, 0, 0] }],
            }));
        });
        const embedPort = await listen(gatedEmbedServer);

        try {
            const app = makeApp();
            const collectionId = 'purge-during-insert';
            const insertPromise = request(app)
                .post('/api/vector/insert')
                .send({
                    collectionId,
                    source: 'openai',
                    model: 'text-embedding-3-small',
                    reverse_proxy: `http://127.0.0.1:${embedPort}/v1`,
                    proxy_password: 'secret',
                    items: [{ hash: 88, text: 'stale-item', index: 0 }],
                })
                .then((r) => r);

            await embedArrived;

            await request(app)
                .post('/api/vector/purge')
                .send({ collectionId })
                .expect(200);

            releaseEmbed();
            const insertRes = await insertPromise;
            expect(insertRes.status).toBe(200);

            const targetDir = path.join(dirs.vectors, 'openai', collectionId);
            expect(fs.existsSync(targetDir)).toBe(false);
        } finally {
            await closeServer(gatedEmbedServer);
        }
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

    test('read-only queries and deletes on missing collections return empty results without creating directories or index.lvec on disk', async () => {
        const missingId = 'never-created-collection';
        const missingId2 = 'never-created-collection-2';
        const missingDir1 = path.join(dirs.vectors, 'webllm', missingId);
        const missingDir2 = path.join(dirs.vectors, 'webllm', missingId2);
        expect(fs.existsSync(missingDir1)).toBe(false);
        expect(fs.existsSync(missingDir2)).toBe(false);

        const app = makeApp();

        const queryRes = await request(app)
            .post('/api/vector/query')
            .send({
                collectionId: missingId,
                searchText: 'hello',
                source: 'webllm',
                embeddings: { hello: [1, 0, 0] },
            })
            .expect(200);
        expect(queryRes.body).toEqual({ metadata: [], hashes: [] });
        expect(fs.existsSync(missingDir1)).toBe(false);

        const queryWithVecRes = await request(app)
            .post('/api/vector/query')
            .send({
                collectionId: missingId,
                searchText: 'hello',
                source: 'webllm',
                embeddings: { hello: [1, 0, 0] },
                includeVectors: true,
            })
            .expect(200);
        expect(queryWithVecRes.body).toEqual({ metadata: [], hashes: [], queryVector: [1, 0, 0] });
        expect(fs.existsSync(missingDir1)).toBe(false);

        const byVecRes = await request(app)
            .post('/api/vector/query-by-vector')
            .send({
                collectionId: missingId,
                vector: [1, 0, 0],
                source: 'webllm',
            })
            .expect(200);
        expect(byVecRes.body).toEqual({ metadata: [], hashes: [] });
        expect(fs.existsSync(missingDir1)).toBe(false);

        const multiRes = await request(app)
            .post('/api/vector/query-multi')
            .send({
                collectionIds: [missingId, missingId2],
                searchText: 'hello',
                source: 'webllm',
                embeddings: { hello: [1, 0, 0] },
            })
            .expect(200);
        expect(multiRes.body).toEqual({});
        expect(fs.existsSync(missingDir1)).toBe(false);
        expect(fs.existsSync(missingDir2)).toBe(false);

        const listRes = await request(app)
            .post('/api/vector/list')
            .send({
                collectionId: missingId,
                source: 'webllm',
            })
            .expect(200);
        expect(listRes.body).toEqual([]);
        expect(fs.existsSync(missingDir1)).toBe(false);

        await request(app)
            .post('/api/vector/delete')
            .send({
                collectionId: missingId,
                source: 'webllm',
                hashes: [12345],
            })
            .expect(200);
        expect(fs.existsSync(missingDir1)).toBe(false);

        await request(app)
            .post('/api/vector/insert')
            .send({
                collectionId: missingId,
                source: 'webllm',
                items: [{ hash: 42, text: 'hello', index: 0 }],
                embeddings: { hello: [1, 0, 0] },
            })
            .expect(200);
        expect(fs.existsSync(path.join(missingDir1, 'index.lvec'))).toBe(true);
        expect(fs.existsSync(path.join(missingDir1, 'index.json'))).toBe(false);

        const afterInsertQuery = await request(app)
            .post('/api/vector/query-by-vector')
            .send({
                collectionId: missingId,
                vector: [1, 0, 0],
                source: 'webllm',
            })
            .expect(200);
        expect(afterInsertQuery.body.hashes).toEqual([42]);

        const mixedMulti = await request(app)
            .post('/api/vector/query-multi')
            .send({
                collectionIds: [missingId, missingId2],
                searchText: 'hello',
                source: 'webllm',
                embeddings: { hello: [1, 0, 0] },
            })
            .expect(200);
        expect(mixedMulti.body[missingId]?.hashes).toEqual([42]);
        expect(mixedMulti.body[missingId2]).toBeUndefined();
        expect(fs.existsSync(missingDir2)).toBe(false);
    });

    test('read routes serve unmigrated legacy index.json purely in memory without modifying disk when storage is read-only', async () => {
        const legacyId = 'ro-legacy-collection';
        const legacyDir = path.join(dirs.vectors, 'webllm', legacyId);
        fs.mkdirSync(legacyDir, { recursive: true });
        const legacyIndexPath = path.join(legacyDir, 'index.json');
        const legacyExtMetaPath = path.join(legacyDir, 'ext-meta.json');
        fs.writeFileSync(legacyExtMetaPath, JSON.stringify({ hash: 77, text: 'chunk-b', index: 1 }), 'utf8');
        fs.writeFileSync(legacyIndexPath, JSON.stringify({
            version: 1,
            items: [
                { id: '1', vector: [1, 0, 0], norm: 1, metadata: { hash: 77, text: 'chunk-a', index: 0 } },
                { id: '2', vector: [0, 1, 0], norm: 1, metadata: {}, metadataFile: 'ext-meta.json' },
            ],
        }), 'utf8');

        setReadOnly(true);
        const app = makeApp();

        const listRes = await request(app)
            .post('/api/vector/list')
            .send({ collectionId: legacyId, source: 'webllm' })
            .expect(200);
        expect(listRes.body).toEqual([77, 77]);

        const qRes = await request(app)
            .post('/api/vector/query')
            .send({
                collectionId: legacyId,
                source: 'webllm',
                searchText: 'probe',
                embeddings: { probe: [0, 1, 0] },
                topK: 2,
                threshold: 0.5,
            })
            .expect(200);
        expect(qRes.body.hashes).toEqual([77]);
        expect(qRes.body.metadata[0].text).toBe('chunk-b');

        const qbvRes = await request(app)
            .post('/api/vector/query-by-vector')
            .send({ collectionId: legacyId, source: 'webllm', vector: [1, 0, 0], topK: 1, threshold: 0.5 })
            .expect(200);
        expect(qbvRes.body.metadata[0].text).toBe('chunk-a');

        const multiRes = await request(app)
            .post('/api/vector/query-multi')
            .send({
                collectionIds: [legacyId],
                source: 'webllm',
                searchText: 'probe',
                embeddings: { probe: [1, 0, 0] },
                topK: 2,
                threshold: 0.5,
            })
            .expect(200);
        expect(multiRes.body[legacyId]?.hashes).toEqual([77]);

        expect(fs.existsSync(legacyIndexPath)).toBe(true);
        expect(fs.existsSync(legacyExtMetaPath)).toBe(true);
        expect(fs.existsSync(path.join(legacyDir, 'index.lvec'))).toBe(false);
    });

    test('/api/vector/insert with >10 items on koboldcpp stores exactly item-count vectors without batch multiplication', async () => {
        const items = Array.from({ length: 12 }, (_, i) => ({
            hash: i + 1,
            text: `chunk-${i}`,
        }));
        const embeddings = Object.fromEntries(items.map((item, i) => [item.text, [i, 1, 2]]));
        const app = makeApp();

        const insertRes = await request(app)
            .post('/api/vector/insert')
            .send({
                collectionId: 'kcpp-batch-test',
                source: 'koboldcpp',
                items,
                embeddings,
            });
        expect(insertRes.status).toBe(200);

        const listRes = await request(app)
            .post('/api/vector/query-multi')
            .send({
                collectionIds: ['kcpp-batch-test'],
                source: 'koboldcpp',
                searchText: 'chunk-11',
                embeddings,
                topK: 20,
            });
        expect(listRes.status).toBe(200);
        const collectionDir = path.join(dirs.vectors, 'koboldcpp', 'kcpp-batch-test');
        expect(fs.existsSync(path.join(collectionDir, 'index.lvec'))).toBe(true);
        expect(fs.existsSync(path.join(collectionDir, 'index.json'))).toBe(false);

        const hashesRes = await request(app)
            .post('/api/vector/list')
            .send({ collectionId: 'kcpp-batch-test', source: 'koboldcpp' })
            .expect(200);
        expect(hashesRes.body).toHaveLength(12);

        const queryRes = await request(app)
            .post('/api/vector/query')
            .send({
                collectionId: 'kcpp-batch-test',
                source: 'koboldcpp',
                searchText: 'chunk-11',
                embeddings,
                topK: 20,
                threshold: -1,
                includeVectors: true,
            })
            .expect(200);
        expect(queryRes.body.metadata).toHaveLength(12);
        const item10 = queryRes.body.metadata.find(it => it.text === 'chunk-10');
        const item11 = queryRes.body.metadata.find(it => it.text === 'chunk-11');
        expect(item10.vector).toEqual([10, 1, 2]);
        expect(item11.vector).toEqual([11, 1, 2]);
    });
});
