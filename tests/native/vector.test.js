import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { resetNativeBindingCache } from '../../src/native/binding.js';
import {
    LEGACY_INDEX_FILE_NAME,
    LVEC_FILE_NAME,
    LocalVectorIndex,
    VectorIndexCorruptError,
    getNativeVector,
    queryMultiLocalIndexes,
} from '../../src/vectors/local-index.js';
import { loadRequiredNativeBinding } from './_addon.js';

function makeDeterministicVector(dim, seed) {
    const out = new Array(dim);
    for (let i = 0; i < dim; i++) {
        out[i] = Math.fround(Math.sin((i + 1) * 0.17 + seed * 1.31) + Math.cos((i + 1) * 0.07 - seed));
    }
    return out;
}

describe('native C++20 LVEC SIMD vector engine, migration, and concurrency', () => {
    let addonPath;
    let prevAddonEnv;
    let prevDisableEnv;
    let tmpDir;

    function enableNative() {
        process.env.LUKER_NATIVE_ADDON = addonPath;
        delete process.env.LUKER_NATIVE_DISABLE;
        resetNativeBindingCache();
    }

    function disableNative() {
        process.env.LUKER_NATIVE_DISABLE = '1';
        resetNativeBindingCache();
    }

    beforeAll(() => {
        prevAddonEnv = process.env.LUKER_NATIVE_ADDON;
        prevDisableEnv = process.env.LUKER_NATIVE_DISABLE;
        const loaded = loadRequiredNativeBinding();
        addonPath = loaded.addonPath;
        enableNative();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-vector-'));
    });

    afterEach(() => {
        enableNative();
    });

    afterAll(() => {
        if (tmpDir) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        if (prevAddonEnv === undefined) delete process.env.LUKER_NATIVE_ADDON;
        else process.env.LUKER_NATIVE_ADDON = prevAddonEnv;
        if (prevDisableEnv === undefined) delete process.env.LUKER_NATIVE_DISABLE;
        else process.env.LUKER_NATIVE_DISABLE = prevDisableEnv;
        resetNativeBindingCache();
    });

    test('async native SIMD CRUD, zero-norm exclusion, strict NaN rejection, and loud failure without native addon', async () => {
        expect(getNativeVector()).not.toBeNull();

        const dim = 768;
        const items = Array.from({ length: 40 }, (_, i) => ({
            vector: makeDeterministicVector(dim, i + 1),
            metadata: { hash: 1000 + i, text: `doc-${i} 中文测试🚀`, index: i },
        }));
        const query = makeDeterministicVector(dim, 17);

        const colDir = path.join(tmpDir, 'native-async-crud');
        const idx = new LocalVectorIndex(colDir);
        await idx.upsertItems(items);
        await idx.upsertItems([
            { vector: new Array(dim).fill(0), metadata: { hash: 9999, text: 'zero-norm', index: 40 } },
        ]);
        expect(fs.existsSync(path.join(colDir, LVEC_FILE_NAME))).toBe(true);

        const hashes = await idx.listHashes();
        expect(hashes).toHaveLength(41);
        expect(hashes).toContain(9999);

        // Zero-norm rows must never match even when threshold is -Infinity
        const allHits = await idx.queryItems(query, 50, { threshold: -Infinity, includeVectors: true });
        expect(allHits).toHaveLength(40);
        expect(allHits.some((h) => h.item.metadata.hash === 9999)).toBe(false);
        expect(allHits[0].item.metadata.hash).toBe(1016);
        expect(Math.abs(allHits[0].score - 1.0)).toBeLessThan(1e-4);
        expect(allHits[0].item.vector).toHaveLength(dim);

        // Zero-norm query vector returns zero matches
        const zeroHits = await idx.queryItems(new Float32Array(dim), 10, { threshold: -Infinity });
        expect(zeroHits).toEqual([]);

        // Non-finite vectors or missing/NaN hashes reject loudly with LVEC_INVALID_ARG
        await expect(idx.upsertItems([
            { vector: [NaN, ...new Array(dim - 1).fill(1)], metadata: { hash: 2000 } },
        ])).rejects.toMatchObject({ code: 'LVEC_INVALID_ARG' });
        await expect(idx.upsertItems([
            { vector: makeDeterministicVector(dim, 1), metadata: { text: 'no-hash' } },
        ])).rejects.toMatchObject({ code: 'LVEC_INVALID_ARG' });
        await expect(idx.queryItems([NaN, ...new Array(dim - 1).fill(1)], 5)).rejects.toMatchObject({
            code: 'LVEC_INVALID_ARG',
        });

        await idx.deleteByHashes([1000, 1001, 9999]);
        const afterDelete = await idx.listHashes();
        expect(afterDelete).toHaveLength(38);
        expect(afterDelete).not.toContain(1000);
        expect(afterDelete).not.toContain(9999);

        // Disabling the native addon fails loudly instead of falling back to a duplicate JS LVEC codec
        disableNative();
        expect(getNativeVector()).toBeNull();
        await expect(idx.listHashes()).rejects.toMatchObject({ code: 'LVEC_NATIVE_UNAVAILABLE' });
        await expect(idx.queryItems(query, 5)).rejects.toMatchObject({ code: 'LVEC_NATIVE_UNAVAILABLE' });
        await expect(idx.upsertItems([items[0]])).rejects.toMatchObject({ code: 'LVEC_NATIVE_UNAVAILABLE' });
    });

    test('performs one-time migration and crash-resumed cleanup of legacy index.json and catches corruption loudly', async () => {
        const legacyDir = path.join(tmpDir, 'legacy-collection');
        fs.mkdirSync(legacyDir, { recursive: true });
        fs.writeFileSync(
            path.join(legacyDir, 'ext-meta-2.json'),
            JSON.stringify({ hash: 202, text: 'external metadata chunk', index: 1 }),
            'utf8',
        );
        const legacyPayload = {
            version: 1,
            metadata_config: {},
            items: [
                {
                    id: 'u1',
                    vector: [1, 0, 0, 0],
                    norm: 1,
                    metadata: { hash: 201, text: 'inline chunk', index: 0 },
                },
                {
                    id: 'u2',
                    vector: [0, 1, 0, 0],
                    norm: 1,
                    metadata: {},
                    metadataFile: 'ext-meta-2.json',
                },
            ],
        };
        fs.writeFileSync(path.join(legacyDir, LEGACY_INDEX_FILE_NAME), JSON.stringify(legacyPayload), 'utf8');

        const idx = new LocalVectorIndex(legacyDir);
        expect(await idx.isIndexCreated()).toBe(true);
        const hits = await idx.queryItems([0, 1, 0, 0], 5, { threshold: 0.5 });

        expect(hits).toHaveLength(1);
        expect(hits[0].item.metadata).toEqual({ hash: 202, text: 'external metadata chunk', index: 1 });
        expect(fs.existsSync(path.join(legacyDir, LVEC_FILE_NAME))).toBe(true);
        expect(fs.existsSync(path.join(legacyDir, LEGACY_INDEX_FILE_NAME))).toBe(false);
        expect(fs.existsSync(path.join(legacyDir, 'ext-meta-2.json'))).toBe(false);

        // Simulate a mid-migration crash where index.lvec was committed before legacy JSON cleanup ran
        fs.writeFileSync(path.join(legacyDir, 'ext-meta-2.json'), JSON.stringify({ hash: 202 }), 'utf8');
        fs.writeFileSync(path.join(legacyDir, LEGACY_INDEX_FILE_NAME), JSON.stringify(legacyPayload), 'utf8');
        expect(await idx.listHashes()).toEqual([201, 202]);
        expect(fs.existsSync(path.join(legacyDir, LEGACY_INDEX_FILE_NAME))).toBe(false);
        expect(fs.existsSync(path.join(legacyDir, 'ext-meta-2.json'))).toBe(false);

        // Corrupt legacy JSON throws VectorIndexCorruptError and preserves the original file untouched
        const badLegacyDir = path.join(tmpDir, 'corrupt-legacy');
        fs.mkdirSync(badLegacyDir, { recursive: true });
        const badLegacyPath = path.join(badLegacyDir, LEGACY_INDEX_FILE_NAME);
        fs.writeFileSync(badLegacyPath, '{corrupt json', 'utf8');
        const badLegacyIdx = new LocalVectorIndex(badLegacyDir);
        await expect(badLegacyIdx.listHashes()).rejects.toBeInstanceOf(VectorIndexCorruptError);
        expect(fs.existsSync(badLegacyPath)).toBe(true);

        // Corrupt index.lvec payload triggers CRC32 mismatch error cleanly on query, listHashes, and empty delete
        const lvecPath = path.join(legacyDir, LVEC_FILE_NAME);
        const bytes = fs.readFileSync(lvecPath);
        bytes[64] ^= 0xFF;
        fs.writeFileSync(lvecPath, bytes);
        await expect(idx.queryItems([1, 0, 0, 0], 5)).rejects.toBeInstanceOf(VectorIndexCorruptError);
        await expect(idx.listHashes()).rejects.toBeInstanceOf(VectorIndexCorruptError);
        await expect(idx.deleteByHashes([])).rejects.toBeInstanceOf(VectorIndexCorruptError);
    });

    test('serializes concurrent upserts across separate LocalVectorIndex instances and preserves multi-chunk hashes', async () => {
        const chunkDir = path.join(tmpDir, 'concurrent-upserts');
        // Fire 12 concurrent upsertItems calls across fresh LocalVectorIndex instances on the same folder
        await Promise.all(Array.from({ length: 12 }, (_, i) => {
            const instance = new LocalVectorIndex(chunkDir);
            return instance.upsertItems([
                { vector: [1, i * 0.1, 0, 0], metadata: { hash: 500 + (i % 3), text: `part-${i}`, index: i } },
            ]);
        }));

        const verifyIdx = new LocalVectorIndex(chunkDir);
        const storedHashes = await verifyIdx.listHashes();
        expect(storedHashes).toHaveLength(12);
        expect(storedHashes.filter((h) => h === 500)).toHaveLength(4);

        const del = await verifyIdx.deleteByHashes([500]);
        expect(del).toEqual({ deleted: 4, remaining: 8 });

        // Concurrent requests hitting an unmigrated legacy index.json with shared-hash chunks
        const raceDir = path.join(tmpDir, 'concurrent-legacy-migration');
        fs.mkdirSync(raceDir, { recursive: true });
        fs.writeFileSync(path.join(raceDir, LEGACY_INDEX_FILE_NAME), JSON.stringify({
            version: 1,
            items: [
                { id: 'c1', vector: [1, 0, 0], norm: 1, metadata: { hash: 900, text: 'legacy-chunk-1', index: 0 } },
                { id: 'c2', vector: [0, 1, 0], norm: 1, metadata: { hash: 900, text: 'legacy-chunk-2', index: 1 } },
            ],
        }), 'utf8');

        const r1 = new LocalVectorIndex(raceDir);
        const r2 = new LocalVectorIndex(raceDir);
        const [hashes1, hits1, hashes2, hits2] = await Promise.all([
            r1.listHashes(),
            r1.queryItems([1, 0, 0], 5, { threshold: 0.5 }),
            r2.listHashes(),
            r2.queryItems([0, 1, 0], 5, { threshold: 0.5 }),
        ]);
        expect(hashes1).toEqual([900, 900]);
        expect(hashes2).toEqual([900, 900]);
        expect(hits1[0].item.metadata.text).toBe('legacy-chunk-1');
        expect(hits2[0].item.metadata.text).toBe('legacy-chunk-2');
        expect(fs.existsSync(path.join(raceDir, LVEC_FILE_NAME))).toBe(true);
        expect(fs.existsSync(path.join(raceDir, LEGACY_INDEX_FILE_NAME))).toBe(false);
    });

    test('multi-collection async SIMD query and Express /api/vector routes operate end-to-end', async () => {
        const colA = path.join(tmpDir, 'multi-a');
        const colB = path.join(tmpDir, 'multi-b');
        await new LocalVectorIndex(colA).upsertItems([
            { vector: [1, 0, 0], metadata: { hash: 1, text: 'a1' } },
            { vector: [0.5, 0.5, 0], metadata: { hash: 2, text: 'a2' } },
        ]);
        await new LocalVectorIndex(colB).upsertItems([
            { vector: [0.95, 0.05, 0], metadata: { hash: 3, text: 'b1' } },
        ]);

        const merged = await queryMultiLocalIndexes(
            [
                { collectionId: 'colA', folderPath: colA },
                { collectionId: 'missing', folderPath: path.join(tmpDir, 'missing') },
                { collectionId: 'colB', folderPath: colB },
            ],
            [1, 0, 0],
            { topK: 2, threshold: 0.5 },
        );
        expect(merged).toHaveLength(2);
        expect(merged[0].collectionId).toBe('colA');
        expect(merged[0].hash).toBe(1);
        expect(merged[1].collectionId).toBe('colB');
        expect(merged[1].hash).toBe(3);

        const { router: vectorsRouter } = await import('../../src/endpoints/vectors.js');
        const userRoot = path.join(tmpDir, 'express-user');
        const vecRoot = path.join(userRoot, 'vectors');
        fs.mkdirSync(vecRoot, { recursive: true });
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'tester' },
                directories: { root: userRoot, vectors: vecRoot },
            };
            next();
        });
        app.use('/api/vector', vectorsRouter);

        const embeddings = {
            alpha: [1, 0, 0, 0],
            beta: [0, 1, 0, 0],
        };
        await request(app)
            .post('/api/vector/insert')
            .send({
                collectionId: 'chat-1',
                source: 'webllm',
                embeddings,
                items: [
                    { hash: 11, text: 'alpha', index: 0 },
                    { hash: 22, text: 'beta', index: 1 },
                ],
            })
            .expect(200);

        const listRes = await request(app)
            .post('/api/vector/list')
            .send({ collectionId: 'chat-1', source: 'webllm' })
            .expect(200);
        expect(listRes.body).toEqual([11, 22]);

        const qbvRes = await request(app)
            .post('/api/vector/query-by-vector')
            .send({ collectionId: 'chat-1', source: 'webllm', vector: [0, 1, 0, 0], topK: 1, threshold: 0.5 })
            .expect(200);
        expect(qbvRes.body.hashes).toEqual([22]);

        const zeroTopKRes = await request(app)
            .post('/api/vector/query-by-vector')
            .send({ collectionId: 'chat-1', source: 'webllm', vector: [0, 1, 0, 0], topK: 0, threshold: -1 })
            .expect(200);
        expect(zeroTopKRes.body).toEqual({ metadata: [], hashes: [] });

        await request(app)
            .post('/api/vector/query-by-vector')
            .send({ collectionId: 'chat-1', source: 'webllm', vector: [0, 'bad', 0, 0], topK: 1 })
            .expect(400);

        await request(app)
            .post('/api/vector/insert')
            .send({
                collectionId: 'chat-1',
                source: 'webllm',
                embeddings,
                items: [{ text: 'alpha', index: 0 }],
            })
            .expect(400);

        await request(app)
            .post('/api/vector/delete')
            .send({ collectionId: 'chat-1', source: 'webllm', hashes: [11] })
            .expect(200);

        const afterDel = await request(app)
            .post('/api/vector/list')
            .send({ collectionId: 'chat-1', source: 'webllm' })
            .expect(200);
        expect(afterDel.body).toEqual([22]);
    });
});
