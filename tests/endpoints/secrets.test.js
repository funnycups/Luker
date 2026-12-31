import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as secretsRouter } from '../../src/endpoints/secrets.js';
import {
    EXPORTABLE_KEYS,
    SECRET_KEYS,
    SecretManager,
    getAllSecrets,
    parseStrictSecretId,
    readSecretState,
} from '../../src/secrets/manager.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';
import { reloadConfigCache } from '../../src/util.js';

describe('secrets route contracts and state scope', () => {
    let userRoot;
    let backupsDir;
    let app;
    const savedAllowKeysEnv = process.env.LUKER_ALLOWKEYSEXPOSURE;

    beforeAll(() => {
        userRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-secrets-test-'));
        backupsDir = path.join(userRoot, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });
        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'alice', admin: true },
                directories: { root: userRoot, backups: backupsDir },
            };
            next();
        });
        app.use('/api/secrets', secretsRouter);
    });

    beforeEach(() => {
        process.env.LUKER_ALLOWKEYSEXPOSURE = 'false';
        reloadConfigCache();
        const secretsPath = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(secretsPath)) fs.unlinkSync(secretsPath);
    });

    afterEach(() => {
        if (savedAllowKeysEnv === undefined) delete process.env.LUKER_ALLOWKEYSEXPOSURE;
        else process.env.LUKER_ALLOWKEYSEXPOSURE = savedAllowKeysEnv;
        reloadConfigCache();
    });

    afterAll(() => {
        fs.rmSync(userRoot, { recursive: true, force: true });
    });

    test('supports full lifecycle for built-in and host secret keys and scopes state output', async () => {
        const builtinKey = SECRET_KEYS.OPENAI;
        const hostKey = 'api_key_host_[2001:db8::1]:8443';
        const extraKey = 'ext:custom-provider.token';

        const w1 = await request(app)
            .post('/api/secrets/write')
            .send({ key: builtinKey, value: 'sk-openai-value-111', label: 'Key One' });
        expect(w1.status).toBe(200);
        const id1 = w1.body.id;

        const w2 = await request(app)
            .post('/api/secrets/write')
            .send({ key: builtinKey, value: 'sk-openai-value-222', label: 'Key Two', activate: false });
        expect(w2.status).toBe(200);
        const id2 = w2.body.id;

        const wHost = await request(app)
            .post('/api/secrets/write')
            .send({ key: hostKey, value: 'host-secret-value-333', label: 'IPv6 Host' });
        expect(wHost.status).toBe(200);

        const wExtra = await request(app)
            .post('/api/secrets/write')
            .send({ key: extraKey, value: 'ext-extra-value-444', label: 'Extra Ext' });
        expect(wExtra.status).toBe(200);

        // /find respects allowKeysExposure=false while allowing EXPORTABLE_KEYS
        const forbiddenFind = await request(app).post('/api/secrets/find').send({ key: builtinKey, id: id1 });
        expect(forbiddenFind.status).toBe(403);

        await request(app).post('/api/secrets/write').send({ key: EXPORTABLE_KEYS[0], value: 'http://127.0.0.1:5000/translate', label: 'Libre' });
        const exportableFind = await request(app).post('/api/secrets/find').send({ key: EXPORTABLE_KEYS[0] });
        expect(exportableFind.status).toBe(200);
        expect(exportableFind.body.value).toBe('http://127.0.0.1:5000/translate');

        process.env.LUKER_ALLOWKEYSEXPOSURE = 'true';
        reloadConfigCache();
        const allowedFind = await request(app).post('/api/secrets/find').send({ key: builtinKey, id: id2 });
        expect(allowedFind.status).toBe(200);
        expect(allowedFind.body.value).toBe('sk-openai-value-222');

        process.env.LUKER_ALLOWKEYSEXPOSURE = 'false';
        reloadConfigCache();

        // Rotate & rename
        const rotateRes = await request(app).post('/api/secrets/rotate').send({ key: builtinKey, id: id2 });
        expect(rotateRes.status).toBe(204);

        const renameRes = await request(app).post('/api/secrets/rename').send({ key: builtinKey, id: id2, label: 'Key Two Active' });
        expect(renameRes.status).toBe(204);

        // /api/secrets/read scopes output to built-in SECRET_KEYS + host keys (skipping _migrated and arbitrary keys)
        const secretsPath = path.join(userRoot, 'secrets.json');
        const rawOnDisk = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
        rawOnDisk._migrated = [];
        fs.writeFileSync(secretsPath, JSON.stringify(rawOnDisk, null, 2), 'utf8');

        const readRes = await request(app).post('/api/secrets/read').send({});
        expect(readRes.status).toBe(200);
        expect(readRes.body[builtinKey]).toEqual([
            { id: id1, value: '*******111', label: 'Key One', active: false },
            { id: id2, value: '*******222', label: 'Key Two Active', active: true },
        ]);
        expect(readRes.body[hostKey]).toHaveLength(1);
        expect(Object.hasOwn(readRes.body, '_migrated')).toBe(false);
        expect(Object.hasOwn(readRes.body, extraKey)).toBe(false);

        // readSecretState returns boolean presence map for built-in SECRET_KEYS only
        const dirs = { root: userRoot, backups: backupsDir };
        const boolState = readSecretState(dirs);
        expect(boolState[builtinKey]).toBe(true);
        expect(boolState[SECRET_KEYS.CLAUDE]).toBe(false);
        expect(boolState[EXPORTABLE_KEYS[0]]).toBe(true);
        expect(Object.hasOwn(boolState, '_migrated')).toBe(false);
        expect(Object.hasOwn(boolState, hostKey)).toBe(false);
        expect(Object.hasOwn(boolState, extraKey)).toBe(false);

        // getAllSecrets skips _migrated and returns active values
        const allSecrets = getAllSecrets(dirs);
        expect(allSecrets[builtinKey]).toBe('sk-openai-value-222');
        expect(allSecrets[extraKey]).toBe('ext-extra-value-444');
        expect(Object.hasOwn(allSecrets, '_migrated')).toBe(false);

        // Delete keys cleanly
        expect((await request(app).post('/api/secrets/delete').send({ key: builtinKey, id: id2 })).status).toBe(204);
        expect((await request(app).post('/api/secrets/delete').send({ key: builtinKey, id: id1 })).status).toBe(204);
        const afterDelete = await request(app).post('/api/secrets/read').send({});
        expect(afterDelete.body[builtinKey]).toBeNull();
    });

    test('validates malformed input types across /api/secrets routes', async () => {
        for (const badKey of ['', 123, null, undefined]) {
            const res = await request(app).post('/api/secrets/write').send({ key: badKey, value: 'x' });
            expect(res.status).toBe(400);
        }

        const badLabel = await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.OPENAI, value: 'x', label: 42 });
        expect(badLabel.status).toBe(400);

        const badActivate = await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.OPENAI, value: 'x', activate: 'yes' });
        expect(badActivate.status).toBe(400);

        const badFind = await request(app).post('/api/secrets/find').send({ key: SECRET_KEYS.OPENAI, id: 123 });
        expect(badFind.status).toBe(400);
        expect((await request(app).post('/api/secrets/find').send({ key: '' })).status).toBe(400);

        const badDelete = await request(app).post('/api/secrets/delete').send({ key: SECRET_KEYS.OPENAI, id: {} });
        expect(badDelete.status).toBe(400);
        expect((await request(app).post('/api/secrets/delete').send({ key: '', id: 'id-1' })).status).toBe(400);

        const badRotate = await request(app).post('/api/secrets/rotate').send({ key: SECRET_KEYS.OPENAI, id: '   ' });
        expect(badRotate.status).toBe(400);

        const badRename = await request(app).post('/api/secrets/rename').send({ key: SECRET_KEYS.OPENAI, id: 'id-1', label: '   ' });
        expect(badRename.status).toBe(400);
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

    test('POST /api/secrets/read returns 200 with null defaults when secrets.json is absent and 500 on corrupted secrets.json', async () => {
        const initialRes = await request(app).post('/api/secrets/read').send({});
        expect(initialRes.status).toBe(200);
        expect(initialRes.body[SECRET_KEYS.OPENAI]).toBeNull();

        fs.writeFileSync(path.join(userRoot, 'secrets.json'), '{ corrupted json', 'utf8');
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const corruptedRes = await request(app).post('/api/secrets/read').send({});
            expect(corruptedRes.status).toBe(500);
            expect(typeof corruptedRes.body?.error).toBe('string');
            expect(corruptedRes.body.error.length).toBeGreaterThan(0);
            expect(errSpy).toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
        }
    });

    test('SecretManager and POST /api/secrets/write honor activate: true vs activate: false', async () => {
        const directories = { root: userRoot };
        const manager = new SecretManager(directories);
        const readDisk = () => JSON.parse(fs.readFileSync(path.join(userRoot, 'secrets.json'), 'utf8'));

        // activate: false on empty slot stores inactive secret without exposing active default
        const onlyId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-aux-only', 'Aux Only', { activate: false });
        expect(readDisk()[SECRET_KEYS.OPENAI]).toEqual([
            { id: onlyId, value: 'sk-aux-only', label: 'Aux Only', active: false },
        ]);
        expect(manager.readSecret(SECRET_KEYS.OPENAI)).toBe('');
        expect(manager.readSecret(SECRET_KEYS.OPENAI, onlyId)).toBe('sk-aux-only');

        // Default writeSecret activates new secret and deactivates previous
        const mainId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-main', 'Main');
        const secondId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-second', 'Second');
        expect(readDisk()[SECRET_KEYS.OPENAI].find(e => e.id === mainId)?.active).toBe(false);
        expect(readDisk()[SECRET_KEYS.OPENAI].find(e => e.id === secondId)?.active).toBe(true);

        // POST /api/secrets/write with activate: false preserves active secret
        const res = await request(app)
            .post('/api/secrets/write')
            .send({ key: SECRET_KEYS.OPENAI, value: 'sk-aux', label: 'Aux', activate: false });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ id: expect.any(String) });
        const entries = readDisk()[SECRET_KEYS.OPENAI];
        expect(entries.find(e => e.id === secondId)?.active).toBe(true);
        expect(entries.find(e => e.id === res.body.id)).toMatchObject({
            id: res.body.id,
            value: 'sk-aux',
            label: 'Aux',
            active: false,
        });
    });

    test('POST /api/secrets/delete-batch atomically deletes across buckets, preserves inactive-only isolation, and validates input', async () => {
        const hostKey = 'api_key_host_relay.example.com';
        const oai1 = (await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.OPENAI, value: 'sk-openai-batch-111', label: 'OAI 1' })).body.id;
        const oai2 = (await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.OPENAI, value: 'sk-openai-batch-222', label: 'OAI 2' })).body.id;
        const claude1 = (await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.CLAUDE, value: 'sk-claude-batch-111', label: 'Claude 1', activate: false })).body.id;
        const claude2 = (await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.CLAUDE, value: 'sk-claude-batch-222', label: 'Claude 2', activate: false })).body.id;
        const host1 = (await request(app).post('/api/secrets/write').send({ key: hostKey, value: 'sk-host-batch-111', label: 'Host 1' })).body.id;

        // Input validation
        for (const badBody of [
            {},
            { items: 'not-array' },
            { items: [null] },
            { items: [{ key: '', id: oai1 }] },
            { items: [{ key: SECRET_KEYS._MIGRATED, id: oai1 }] },
            { items: [{ key: SECRET_KEYS.OPENAI, id: '' }] },
            { items: [{ key: SECRET_KEYS.OPENAI, id: '   ' }] },
            { items: [{ key: SECRET_KEYS.OPENAI, id: 123 }] },
        ]) {
            const badRes = await request(app).post('/api/secrets/delete-batch').send(badBody);
            expect(badRes.status).toBe(400);
        }

        // Read-only guard
        setReadOnly(true);
        try {
            const roRes = await request(app)
                .post('/api/secrets/delete-batch')
                .send({ items: [{ key: SECRET_KEYS.OPENAI, id: oai2 }] });
            expect(roRes.status).toBe(503);
            expect(roRes.body).toMatchObject({ error: 'storage_read_only' });
        } finally {
            setReadOnly(false);
        }

        // Batch delete active OpenAI key (oai2), one inactive-only Claude key (claude1), full host bucket (host1), plus duplicate/nonexistent no-ops
        const batchRes = await request(app)
            .post('/api/secrets/delete-batch')
            .send({
                items: [
                    { key: SECRET_KEYS.OPENAI, id: oai2 },
                    { key: SECRET_KEYS.OPENAI, id: oai2 },
                    { key: SECRET_KEYS.CLAUDE, id: claude1 },
                    { key: hostKey, id: host1 },
                    { key: SECRET_KEYS.DEEPSEEK, id: 'missing-id' },
                ],
            });
        expect(batchRes.status).toBe(200);
        expect(batchRes.body).toEqual({
            deleted: 3,
            affectedKeys: [SECRET_KEYS.OPENAI, SECRET_KEYS.CLAUDE, hostKey],
        });

        const readRes = await request(app).post('/api/secrets/read').send({});
        expect(readRes.status).toBe(200);
        // OpenAI had an active key deleted, so remaining oai1 becomes active
        expect(readRes.body[SECRET_KEYS.OPENAI]).toEqual([
            { id: oai1, value: '*******111', label: 'OAI 1', active: true },
        ]);
        // Claude bucket was inactive-only, so remaining claude2 stays inactive without leaking to global default
        expect(readRes.body[SECRET_KEYS.CLAUDE]).toEqual([
            { id: claude2, value: '*******222', label: 'Claude 2', active: false },
        ]);
        // Emptied host bucket is pruned
        expect(Object.hasOwn(readRes.body, hostKey)).toBe(false);
    });
});
