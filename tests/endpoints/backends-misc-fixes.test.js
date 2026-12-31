// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { TEXTGEN_TYPES } from '../../src/constants.js';
import { SECRET_KEYS, SecretManager } from '../../src/secrets/manager.js';
import { initStorage } from '../../src/storage/index.js';
import { reloadConfigCache } from '../../src/util.js';

const fetchMock = jest.fn();

jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    default: fetchMock,
    __esModule: true,
}));

const { router: textCompletionsRouter } = await import('../../src/endpoints/backends/text-completions.js');
const { router: koboldRouter } = await import('../../src/endpoints/backends/kobold.js');
const { router: vectorsRouter } = await import('../../src/endpoints/vectors.js');

describe('backend misc fixes', () => {
    const handle = 'backends-misc-user';
    let tempRoot;
    let userRoot;
    let dirs;
    let prevAllowKeysEnv;
    let app;

    beforeAll(async () => {
        prevAllowKeysEnv = process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        process.env.LUKER_ALLOW_KEYS_EXPOSURE = 'true';
        reloadConfigCache();

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-backends-misc-'));
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
            vectors: path.join(userRoot, 'vectors'),
            chats: path.join(userRoot, 'chats'),
            characters: path.join(userRoot, 'characters'),
        };
        fs.mkdirSync(dirs.vectors, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle: ${h}`);
            },
        });

        const sm = new SecretManager(dirs);
        sm.writeSecret(SECRET_KEYS.KOBOLDCPP, 'sk-kobold-status-key', 'KoboldCpp');

        app = express();
        app.use(express.json({ limit: '5mb' }));
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/backends/text-completions', textCompletionsRouter);
        app.use('/api/backends/kobold', koboldRouter);
        app.use('/api/vector', vectorsRouter);
    });

    beforeEach(() => {
        fetchMock.mockReset();
    });

    afterAll(() => {
        if (prevAllowKeysEnv === undefined) {
            delete process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        } else {
            process.env.LUKER_ALLOW_KEYS_EXPOSURE = prevAllowKeysEnv;
        }
        reloadConfigCache();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('/api/backends/text-completions/props omits chat_template_hash instead of throwing 500 when chat_template is missing', async () => {
        fetchMock.mockResolvedValueOnce(new Response(
            JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        ));

        const res = await request(app)
            .post('/api/backends/text-completions/props')
            .send({
                api_server: 'http://127.0.0.1:8080',
                api_type: TEXTGEN_TYPES.LLAMACPP,
            });

        expect(res.status).toBe(200);
        expect(res.body.default_generation_settings).toEqual({ n_ctx: 4096 });
        expect(res.body.chat_template_hash).toBeUndefined();
    });

    test('/api/backends/kobold/status forwards resolved Authorization headers to all three probes', async () => {
        fetchMock.mockImplementation(async (url) => {
            const s = String(url);
            if (s.endsWith('/v1/info/version')) {
                return new Response(JSON.stringify({ result: '1.2.3' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (s.endsWith('/extra/version')) {
                return new Response(JSON.stringify({ result: '1.80' }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({ result: 'kobold-model' }), { status: 200, headers: { 'content-type': 'application/json' } });
        });

        const res = await request(app)
            .post('/api/backends/kobold/status')
            .send({
                api_server: 'http://127.0.0.1:5001',
                api_type: TEXTGEN_TYPES.KOBOLDCPP,
            });

        expect(res.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        for (const [, init] of fetchMock.mock.calls) {
            expect(init?.headers?.Authorization).toBe('Bearer sk-kobold-status-key');
        }
    });

    test('/api/vector/insert with >10 items on koboldcpp stores exactly item-count vectors (no batch multiplication)', async () => {
        const items = Array.from({ length: 12 }, (_, i) => ({
            hash: i + 1,
            text: `chunk-${i}`,
        }));
        const embeddings = Object.fromEntries(items.map((item, i) => [item.text, [i, 1, 2]]));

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
