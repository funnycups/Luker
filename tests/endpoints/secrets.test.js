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
    isAllowedSecretKey,
    parseStrictSecretId,
    readSecretState,
} from '../../src/secrets/manager.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';
import { reloadConfigCache } from '../../src/util.js';

describe('secrets open safe key validation and state merging', () => {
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

    test('supports full lifecycle for custom extension keys and merges them into getSecretState and readSecretState', async () => {
        const customKey = 'api_key_unknown_custom';
        const secondCustomKey = 'ext:custom-provider.token';
        const hostKey = 'api_key_host_[2001:db8::1]:8443';

        const w1 = await request(app)
            .post('/api/secrets/write')
            .send({ key: customKey, value: 'ext-secret-value-111', label: 'Ext One' });
        expect(w1.status).toBe(200);
        const id1 = w1.body.id;

        const w2 = await request(app)
            .post('/api/secrets/write')
            .send({ key: customKey, value: 'ext-secret-value-222', label: 'Ext Two', activate: false });
        expect(w2.status).toBe(200);
        const id2 = w2.body.id;

        const wHost = await request(app)
            .post('/api/secrets/write')
            .send({ key: hostKey, value: 'host-secret-value-333', label: 'IPv6 Host' });
        expect(wHost.status).toBe(200);

        const wSecond = await request(app)
            .post('/api/secrets/write')
            .send({ key: secondCustomKey, value: 'ext-second-value-444', label: 'Second Ext' });
        expect(wSecond.status).toBe(200);

        // /find respects allowKeysExposure=false for custom keys while allowing EXPORTABLE_KEYS
        const forbiddenFind = await request(app).post('/api/secrets/find').send({ key: customKey, id: id1 });
        expect(forbiddenFind.status).toBe(403);

        await request(app).post('/api/secrets/write').send({ key: EXPORTABLE_KEYS[0], value: 'http://127.0.0.1:5000/translate', label: 'Libre' });
        const exportableFind = await request(app).post('/api/secrets/find').send({ key: EXPORTABLE_KEYS[0] });
        expect(exportableFind.status).toBe(200);
        expect(exportableFind.body.value).toBe('http://127.0.0.1:5000/translate');

        process.env.LUKER_ALLOWKEYSEXPOSURE = 'true';
        reloadConfigCache();
        const allowedFind = await request(app).post('/api/secrets/find').send({ key: customKey, id: id2 });
        expect(allowedFind.status).toBe(200);
        expect(allowedFind.body.value).toBe('ext-secret-value-222');

        process.env.LUKER_ALLOWKEYSEXPOSURE = 'false';
        reloadConfigCache();

        // Rotate & rename custom key
        const rotateRes = await request(app).post('/api/secrets/rotate').send({ key: customKey, id: id2 });
        expect(rotateRes.status).toBe(204);

        const renameRes = await request(app).post('/api/secrets/rename').send({ key: customKey, id: id2, label: 'Ext Two Active' });
        expect(renameRes.status).toBe(204);

        // Seed an empty custom array and unsafe/internal keys on disk to verify filtering and null semantics
        const secretsPath = path.join(userRoot, 'secrets.json');
        const rawOnDisk = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
        rawOnDisk._migrated = [];
        rawOnDisk.empty_custom_slot = [];
        rawOnDisk['../unsafe_path'] = [{ id: 'bad', value: 'bad', label: 'Bad', active: true }];
        fs.writeFileSync(secretsPath, JSON.stringify(rawOnDisk, null, 2), 'utf8');

        const readRes = await request(app).post('/api/secrets/read').send({});
        expect(readRes.status).toBe(200);
        expect(readRes.body[customKey]).toEqual([
            { id: id1, value: '*******111', label: 'Ext One', active: false },
            { id: id2, value: '*******222', label: 'Ext Two Active', active: true },
        ]);
        expect(readRes.body[hostKey]).toHaveLength(1);
        expect(readRes.body[secondCustomKey]).toHaveLength(1);
        expect(readRes.body.empty_custom_slot).toBeNull();
        expect(Object.hasOwn(readRes.body, '_migrated')).toBe(false);
        expect(Object.hasOwn(readRes.body, '../unsafe_path')).toBe(false);

        // readSecretState returns boolean presence map including custom, host, and built-in keys
        const dirs = { root: userRoot, backups: backupsDir };
        const boolState = readSecretState(dirs);
        expect(boolState[SECRET_KEYS.OPENAI]).toBe(false);
        expect(boolState[EXPORTABLE_KEYS[0]]).toBe(true);
        expect(boolState[customKey]).toBe(true);
        expect(boolState[hostKey]).toBe(true);
        expect(boolState[secondCustomKey]).toBe(true);
        expect(boolState.empty_custom_slot).toBe(false);
        expect(Object.hasOwn(boolState, '_migrated')).toBe(false);
        expect(Object.hasOwn(boolState, '../unsafe_path')).toBe(false);

        // getAllSecrets skips _migrated and unsafe keys while returning active custom keys
        const allSecrets = getAllSecrets(dirs);
        expect(allSecrets[customKey]).toBe('ext-secret-value-222');
        expect(Object.hasOwn(allSecrets, '_migrated')).toBe(false);
        expect(Object.hasOwn(allSecrets, '../unsafe_path')).toBe(false);

        // Delete custom keys cleanly
        expect((await request(app).post('/api/secrets/delete').send({ key: customKey, id: id2 })).status).toBe(204);
        expect((await request(app).post('/api/secrets/delete').send({ key: customKey, id: id1 })).status).toBe(204);
        const afterDelete = await request(app).post('/api/secrets/read').send({});
        expect(Object.hasOwn(afterDelete.body, customKey)).toBe(false);
    });

    test('rejects unsafe, internal, prototype-pollution, and malformed keys across routes and SecretManager', async () => {
        const badKeys = [
            '',
            '   ',
            '_migrated',
            '_internal',
            '__proto__',
            'constructor',
            'prototype',
            'toString',
            'valueOf',
            'hasOwnProperty',
            '../secrets',
            'foo/bar',
            'foo\\bar',
            'foo..bar',
            'key with space',
            'api_key_host_',
            'api_key_host_http://example.com',
            'api_key_host_example.com/path',
            'api_key_host_example.com:',
            123,
            null,
        ];

        for (const badKey of badKeys) {
            expect(isAllowedSecretKey(badKey)).toBe(false);
            const res = await request(app).post('/api/secrets/write').send({ key: badKey, value: 'x' });
            expect(res.status).toBe(400);
        }
        expect(({}).polluted).toBeUndefined();

        for (const validKey of [
            SECRET_KEYS.OPENAI,
            'api_key_unknown_custom',
            'my-extension.secret:v1',
            'api_key_host_example.com',
            'api_key_host_api.example.com:8443',
            'api_key_host_127.0.0.1:5000',
            'api_key_host_[::1]',
            'api_key_host_[2001:db8::1]:8443',
        ]) {
            expect(isAllowedSecretKey(validKey)).toBe(true);
        }

        const badLabel = await request(app).post('/api/secrets/write').send({ key: SECRET_KEYS.OPENAI, value: 'x', label: 42 });
        expect(badLabel.status).toBe(400);

        const badFind = await request(app).post('/api/secrets/find').send({ key: SECRET_KEYS.OPENAI, id: 123 });
        expect(badFind.status).toBe(400);
        expect((await request(app).post('/api/secrets/find').send({ key: 'constructor' })).status).toBe(400);

        const badDelete = await request(app).post('/api/secrets/delete').send({ key: SECRET_KEYS.OPENAI, id: {} });
        expect(badDelete.status).toBe(400);
        expect((await request(app).post('/api/secrets/delete').send({ key: '__proto__', id: 'id-1' })).status).toBe(400);

        const badRotate = await request(app).post('/api/secrets/rotate').send({ key: SECRET_KEYS.OPENAI, id: '   ' });
        expect(badRotate.status).toBe(400);
        expect((await request(app).post('/api/secrets/rotate').send({ key: 'prototype', id: 'id-1' })).status).toBe(400);

        const badRename = await request(app).post('/api/secrets/rename').send({ key: SECRET_KEYS.OPENAI, id: 'id-1', label: '   ' });
        expect(badRename.status).toBe(400);
        expect((await request(app).post('/api/secrets/rename').send({ key: '_migrated', id: 'id-1', label: 'New' })).status).toBe(400);

        const manager = new SecretManager({ root: userRoot, backups: backupsDir });
        expect(() => manager.writeSecret('__proto__', 'x')).toThrow(/Invalid secret key/);
        expect(() => manager.deleteSecret('constructor', 'id-1')).toThrow(/Invalid secret key/);
        expect(() => manager.rotateSecret('prototype', 'id-1')).toThrow(/Invalid secret key/);
        expect(() => manager.renameSecret('_migrated', 'id-1', 'lbl')).toThrow(/Invalid secret key/);
        expect(manager.readSecret('constructor')).toBe('');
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
});
