import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as secretsRouter } from '../../src/endpoints/secrets.js';
import { SECRET_KEYS, isAllowedSecretKey, parseStrictSecretId } from '../../src/secrets/manager.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';

describe('secrets route validation and VoxSherpa key', () => {
    let userRoot;
    let app;

    beforeAll(() => {
        userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-secrets-test-'));
        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'alice', admin: true },
                directories: { root: userRoot },
            };
            next();
        });
        app.use('/api/secrets', secretsRouter);
    });

    beforeEach(() => {
        const secretsPath = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(secretsPath)) fs.unlinkSync(secretsPath);
    });

    afterAll(() => {
        fs.rmSync(userRoot, { recursive: true, force: true });
    });

    test('SECRET_KEYS.VOXSHERPA round-trips through /api/secrets/write and /read', async () => {
        const writeRes = await request(app)
            .post('/api/secrets/write')
            .send({ key: SECRET_KEYS.VOXSHERPA, value: 'vs-token-123', label: 'Vox' });
        expect(writeRes.status).toBe(200);
        expect(typeof writeRes.body.id).toBe('string');

        const readRes = await request(app)
            .post('/api/secrets/read')
            .send({});
        expect(readRes.status).toBe(200);
        expect(readRes.body[SECRET_KEYS.VOXSHERPA]).toHaveLength(1);
    });

    test('rejects disallowed keys and non-string keys or ids with 400', async () => {
        for (const payload of [
            { key: '_migrated', value: 'x' },
            { key: '__proto__', value: 'x' },
            { key: 'api_key_unknown_custom', value: 'x' },
            { key: 123, value: 'x' },
            { key: SECRET_KEYS.OPENAI, value: 'x', label: 42 },
        ]) {
            const res = await request(app).post('/api/secrets/write').send(payload);
            expect(res.status).toBe(400);
        }

        const badFind = await request(app).post('/api/secrets/find').send({ key: SECRET_KEYS.OPENAI, id: 123 });
        expect(badFind.status).toBe(400);

        const badDelete = await request(app).post('/api/secrets/delete').send({ key: SECRET_KEYS.OPENAI, id: {} });
        expect(badDelete.status).toBe(400);

        const badRotate = await request(app).post('/api/secrets/rotate').send({ key: SECRET_KEYS.OPENAI, id: '   ' });
        expect(badRotate.status).toBe(400);

        const badRename = await request(app).post('/api/secrets/rename').send({ key: SECRET_KEYS.OPENAI, id: 'id-1', label: '   ' });
        expect(badRename.status).toBe(400);

        expect(isAllowedSecretKey('api_key_host_example.com')).toBe(true);
        expect(isAllowedSecretKey('api_key_host_')).toBe(false);
        expect(isAllowedSecretKey('_migrated')).toBe(false);
    });

    test('parseStrictSecretId handles string false accurately', () => {
        expect(parseStrictSecretId({ body: { strict_secret_id: 'false' } })).toBe(false);
        expect(parseStrictSecretId({ body: { strict_secret_id: false } })).toBe(false);
        expect(parseStrictSecretId({ body: { strict_secret_id: 'true' } })).toBe(true);
        expect(parseStrictSecretId({ body: { strict_secret_id: true } })).toBe(true);
        expect(parseStrictSecretId('false')).toBe(false);
        expect(parseStrictSecretId('true')).toBe(true);
    });

    test('blocks /api/secrets/write with 503 when read-only mode is enabled before storage init', async () => {
        setReadOnly(true);
        try {
            const res = await request(app)
                .post('/api/secrets/write')
                .send({ key: SECRET_KEYS.OPENAI, value: 'sk-blocked', label: 'Blocked' });
            expect(res.status).toBe(503);
            expect(res.body).toMatchObject({ error: 'storage_read_only' });
            expect(fs.existsSync(path.join(userRoot, 'secrets.json'))).toBe(false);
        } finally {
            setReadOnly(false);
        }
    });
});
