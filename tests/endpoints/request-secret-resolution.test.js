// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import * as secretsEndpoint from '../../src/endpoints/secrets.js';
import * as secretsManager from '../../src/secrets/manager.js';

const {
    SECRET_KEYS,
    SECRETS_FILE,
    SecretManager,
    SecretResolutionError,
    parseRequestedSecretId,
    resolveSecretValue,
    resolveRequestSecret,
    requireRequestSecret,
} = secretsManager;

const tempDirs = [];

function createTempDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-secret-resolution-'));
    const backups = path.join(root, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    tempDirs.push(root);
    return { root, backups };
}

function readRawSecrets(directories) {
    return JSON.parse(fs.readFileSync(path.join(directories.root, SECRETS_FILE), 'utf8'));
}

function createMiddlewareApp(key, options, handler) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { directories: options.directories };
        next();
    });
    const middlewareOptions = { ...options };
    delete middlewareOptions.directories;
    app.post('/test', requireRequestSecret(key, middlewareOptions), handler);
    return app;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('request secret resolution exports', () => {
    test('src/endpoints/secrets.js re-exports all strict resolution primitives with identity parity', () => {
        for (const name of [
            'SecretResolutionError',
            'parseRequestedSecretId',
            'resolveSecretValue',
            'resolveRequestSecret',
            'requireRequestSecret',
        ]) {
            expect(secretsManager[name]).toBeDefined();
            expect(secretsEndpoint[name]).toBe(secretsManager[name]);
        }
    });

    test('SecretResolutionError defaults status to 400 and preserves code and message', () => {
        const error = new SecretResolutionError(undefined, 'secret_missing', 'No key configured.');
        expect(error).toBeInstanceOf(Error);
        expect(error).toBeInstanceOf(SecretResolutionError);
        expect(error.name).toBe('SecretResolutionError');
        expect(error.status).toBe(400);
        expect(error.code).toBe('secret_missing');
        expect(error.message).toBe('No key configured.');
    });
});

describe('parseRequestedSecretId', () => {
    test('returns empty string when omitted, undefined, null, or empty', () => {
        expect(parseRequestedSecretId(undefined)).toBe('');
        expect(parseRequestedSecretId({})).toBe('');
        expect(parseRequestedSecretId({ body: null })).toBe('');
        expect(parseRequestedSecretId({ body: {} })).toBe('');
        expect(parseRequestedSecretId({ body: { secret_id: undefined } })).toBe('');
        expect(parseRequestedSecretId({ body: { secret_id: null } })).toBe('');
        expect(parseRequestedSecretId({ body: { secret_id: '' } })).toBe('');
        expect(parseRequestedSecretId({ body: { secretId: undefined } })).toBe('');
        expect(parseRequestedSecretId({ body: { secretId: null } })).toBe('');
        expect(parseRequestedSecretId({ body: { secretId: '' } })).toBe('');
    });

    test('prefers secret_id over secretId and ignores inherited properties', () => {
        expect(parseRequestedSecretId({ body: { secret_id: 'primary', secretId: 'secondary' } })).toBe('primary');
        expect(parseRequestedSecretId({ body: { secret_id: '', secretId: 'secondary' } })).toBe('');
        expect(parseRequestedSecretId({ body: { secret_id: null, secretId: 'secondary' } })).toBe('');
        expect(parseRequestedSecretId({ body: { secret_id: undefined, secretId: 'secondary' } })).toBe('secondary');

        const inherited = Object.create({ secret_id: 'from-proto', secretId: 'from-proto-camel' });
        expect(parseRequestedSecretId({ body: inherited })).toBe('');
    });

    test('trims valid string values from secret_id and secretId', () => {
        expect(parseRequestedSecretId({ body: { secret_id: '  key-123  ' } })).toBe('key-123');
        expect(parseRequestedSecretId({ body: { secretId: '\tkey-456\n' } })).toBe('key-456');
    });

    test.each([
        ['number', 42],
        ['boolean true', true],
        ['boolean false', false],
        ['object', { id: 'x' }],
        ['array', ['x']],
        ['whitespace-only string', '   '],
        ['tabs and newlines', '\t\n'],
    ])('throws invalid_secret_id for %s', (_label, invalidValue) => {
        let caught;
        try {
            parseRequestedSecretId({ body: { secret_id: invalidValue } });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SecretResolutionError);
        expect(caught.status).toBe(400);
        expect(caught.code).toBe('invalid_secret_id');
    });
});

describe('resolveSecretValue and resolveRequestSecret', () => {
    test('resolves active secret when secret_id is omitted or empty', () => {
        const directories = createTempDirectories();
        const manager = new SecretManager(directories);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Active');
        manager.writeSecret(SECRET_KEYS.NOVEL, 'secondary-novel-secret', 'Secondary', { activate: false });

        expect(resolveSecretValue({ directories, key: SECRET_KEYS.NOVEL })).toBe('active-novel-secret');
        expect(resolveRequestSecret({ user: { directories }, body: {} }, SECRET_KEYS.NOVEL)).toBe('active-novel-secret');
        expect(resolveRequestSecret({ user: { directories }, body: { secret_id: '' } }, SECRET_KEYS.NOVEL)).toBe('active-novel-secret');
        expect(resolveRequestSecret({ user: { directories }, body: { secret_id: null } }, SECRET_KEYS.NOVEL)).toBe('active-novel-secret');
    });

    test('resolves non-active secret by secret_id or secretId without altering active flag', () => {
        const directories = createTempDirectories();
        const manager = new SecretManager(directories);
        const activeId = manager.writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Active');
        const secondaryId = manager.writeSecret(SECRET_KEYS.NOVEL, 'secondary-novel-secret', 'Secondary', { activate: false });

        expect(resolveRequestSecret(
            { user: { directories }, body: { secret_id: `  ${secondaryId}  ` } },
            SECRET_KEYS.NOVEL,
        )).toBe('secondary-novel-secret');
        expect(resolveRequestSecret(
            { user: { directories }, body: { secretId: secondaryId } },
            SECRET_KEYS.NOVEL,
        )).toBe('secondary-novel-secret');
        expect(resolveSecretValue({
            directories,
            key: SECRET_KEYS.NOVEL,
            secretId: secondaryId,
        })).toBe('secondary-novel-secret');

        const stored = readRawSecrets(directories)[SECRET_KEYS.NOVEL];
        expect(stored.find(entry => entry.id === activeId).active).toBe(true);
        expect(stored.find(entry => entry.id === secondaryId).active).toBe(false);
    });

    test('throws secret_not_found for absent or deleted explicit secret_id even when active secret exists', () => {
        const directories = createTempDirectories();
        const manager = new SecretManager(directories);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Active');
        const deletedId = manager.writeSecret(SECRET_KEYS.NOVEL, 'deleted-novel-secret', 'Deleted', { activate: false });
        manager.deleteSecret(SECRET_KEYS.NOVEL, deletedId);

        for (const missingId of ['nonexistent-id', deletedId]) {
            let caught;
            try {
                resolveRequestSecret({ user: { directories }, body: { secret_id: missingId } }, SECRET_KEYS.NOVEL);
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(SecretResolutionError);
            expect(caught.status).toBe(400);
            expect(caught.code).toBe('secret_not_found');
            expect(caught.message).toContain(missingId);
            expect(caught.message).not.toContain('active-novel-secret');
        }
    });

    test('enforces slot isolation unless fallbackKeys explicitly includes the other slot', () => {
        const directories = createTempDirectories();
        const manager = new SecretManager(directories);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Novel Active');
        const customId = manager.writeSecret(SECRET_KEYS.CUSTOM, 'custom-only-secret', 'Custom');

        let caught;
        try {
            resolveRequestSecret({ user: { directories }, body: { secret_id: customId } }, SECRET_KEYS.NOVEL);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SecretResolutionError);
        expect(caught.status).toBe(400);
        expect(caught.code).toBe('secret_not_found');

        expect(resolveRequestSecret(
            { user: { directories }, body: { secret_id: customId } },
            SECRET_KEYS.NOVEL,
            { fallbackKeys: [SECRET_KEYS.CUSTOM] },
        )).toBe('custom-only-secret');
    });

    test('honors required option and skips creating secrets.json when absent', () => {
        const directories = createTempDirectories();
        const secretsPath = path.join(directories.root, SECRETS_FILE);

        expect(resolveRequestSecret({ user: { directories }, body: {} }, SECRET_KEYS.NOVEL)).toBe('');
        expect(resolveSecretValue({ directories, key: SECRET_KEYS.NOVEL, required: false })).toBe('');
        expect(fs.existsSync(secretsPath)).toBe(false);

        let caught;
        try {
            resolveRequestSecret({ user: { directories }, body: {} }, SECRET_KEYS.NOVEL, { required: true });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SecretResolutionError);
        expect(caught.status).toBe(400);
        expect(caught.code).toBe('secret_missing');
        expect(caught.message).toContain(SECRET_KEYS.NOVEL);
        expect(fs.existsSync(secretsPath)).toBe(false);
    });

    test('rejects invalid explicit secretId passed directly to resolveSecretValue or resolveRequestSecret', () => {
        const directories = createTempDirectories();

        for (const badId of [123, '   ']) {
            let caughtValueError;
            try {
                resolveSecretValue({
                    directories,
                    key: SECRET_KEYS.NOVEL,
                    secretId: /** @type {any} */ (badId),
                });
            } catch (error) {
                caughtValueError = error;
            }
            expect(caughtValueError).toBeInstanceOf(SecretResolutionError);
            expect(caughtValueError.status).toBe(400);
            expect(caughtValueError.code).toBe('invalid_secret_id');

            let caughtRequestError;
            try {
                resolveRequestSecret(
                    { user: { directories }, body: {} },
                    SECRET_KEYS.NOVEL,
                    { secretId: /** @type {any} */ (badId) },
                );
            } catch (error) {
                caughtRequestError = error;
            }
            expect(caughtRequestError).toBeInstanceOf(SecretResolutionError);
            expect(caughtRequestError.status).toBe(400);
            expect(caughtRequestError.code).toBe('invalid_secret_id');
        }
    });

    test('skips empty stored secret values when resolving explicit or active entries', () => {
        const directories = createTempDirectories();
        const sharedId = 'shared-secret-id';
        fs.writeFileSync(path.join(directories.root, SECRETS_FILE), JSON.stringify({
            [SECRET_KEYS.NOVEL]: [{ id: sharedId, value: '', label: 'Empty Novel', active: true }],
            [SECRET_KEYS.CUSTOM]: [{ id: sharedId, value: 'fallback-secret', label: 'Custom Fallback', active: true }],
        }));

        expect(resolveSecretValue({
            directories,
            key: SECRET_KEYS.NOVEL,
            secretId: sharedId,
            fallbackKeys: [SECRET_KEYS.CUSTOM],
        })).toBe('fallback-secret');
        expect(resolveSecretValue({
            directories,
            key: SECRET_KEYS.NOVEL,
            fallbackKeys: [SECRET_KEYS.CUSTOM],
        })).toBe('fallback-secret');

        let caught;
        try {
            resolveSecretValue({
                directories,
                key: SECRET_KEYS.NOVEL,
                secretId: sharedId,
            });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(SecretResolutionError);
        expect(caught.status).toBe(400);
        expect(caught.code).toBe('secret_not_found');
    });

    test('honors explicit secretId override option over req.body.secret_id', () => {
        const directories = createTempDirectories();
        const manager = new SecretManager(directories);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Active');
        const secondaryId = manager.writeSecret(SECRET_KEYS.NOVEL, 'secondary-novel-secret', 'Secondary', { activate: false });

        expect(resolveRequestSecret(
            { user: { directories }, body: { secret_id: secondaryId } },
            SECRET_KEYS.NOVEL,
            { secretId: null },
        )).toBe('active-novel-secret');
        expect(resolveRequestSecret(
            { user: { directories }, body: { secret_id: 'invalid-body-id' } },
            SECRET_KEYS.NOVEL,
            { secretId: undefined },
        )).toBe('active-novel-secret');
        expect(resolveRequestSecret(
            { user: { directories }, body: { secret_id: 'invalid-body-id' } },
            SECRET_KEYS.NOVEL,
            { secretId: ` ${secondaryId} ` },
        )).toBe('secondary-novel-secret');
    });

    test('throws raw TypeError when request.user is missing', () => {
        let caught;
        try {
            resolveRequestSecret({ body: {} }, SECRET_KEYS.NOVEL);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(TypeError);
        expect(caught).not.toBeInstanceOf(SecretResolutionError);
    });
});

describe('requireRequestSecret middleware', () => {
    test('attaches req.resolvedSecret and calls next for active and explicit secret_id', async () => {
        const directories = createTempDirectories();
        const manager = new SecretManager(directories);
        manager.writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Active');
        const secondaryId = manager.writeSecret(SECRET_KEYS.NOVEL, 'secondary-novel-secret', 'Secondary', { activate: false });

        const app = createMiddlewareApp(SECRET_KEYS.NOVEL, { directories }, (req, res) => {
            res.json({ secret: req.resolvedSecret });
        });

        const activeResponse = await request(app).post('/test').send({});
        expect(activeResponse.status).toBe(200);
        expect(activeResponse.body).toEqual({ secret: 'active-novel-secret' });

        const explicitResponse = await request(app).post('/test').send({ secret_id: secondaryId });
        expect(explicitResponse.status).toBe(200);
        expect(explicitResponse.body).toEqual({ secret: 'secondary-novel-secret' });
    });

    test('returns 400 { error } and skips route handler for missing key, invalid secret_id, and nonexistent secret_id', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const emptyDirectories = createTempDirectories();
            const handler = jest.fn((req, res) => res.json({ secret: req.resolvedSecret }));
            const emptyApp = createMiddlewareApp(SECRET_KEYS.NOVEL, { directories: emptyDirectories }, handler);

            const missingRes = await request(emptyApp).post('/test').send({});
            expect(missingRes.status).toBe(400);
            expect(typeof missingRes.body.error).toBe('string');
            expect(missingRes.body.error.length).toBeGreaterThan(0);

            const populatedDirectories = createTempDirectories();
            new SecretManager(populatedDirectories).writeSecret(SECRET_KEYS.NOVEL, 'active-novel-secret', 'Active');
            const app = createMiddlewareApp(SECRET_KEYS.NOVEL, { directories: populatedDirectories }, handler);

            const invalidRes = await request(app).post('/test').send({ secret_id: '   ' });
            expect(invalidRes.status).toBe(400);
            expect(typeof invalidRes.body.error).toBe('string');

            const notFoundRes = await request(app).post('/test').send({ secret_id: 'does-not-exist' });
            expect(notFoundRes.status).toBe(400);
            expect(typeof notFoundRes.body.error).toBe('string');
            expect(notFoundRes.body.error).not.toContain('active-novel-secret');

            expect(handler).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledTimes(3);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('respects fallbackKeys option', async () => {
        const directories = createTempDirectories();
        const customId = new SecretManager(directories).writeSecret(SECRET_KEYS.CUSTOM, 'custom-secret', 'Custom');
        const app = createMiddlewareApp(
            SECRET_KEYS.NOVEL,
            { directories, fallbackKeys: [SECRET_KEYS.CUSTOM] },
            (req, res) => res.json({ secret: req.resolvedSecret }),
        );

        const res = await request(app).post('/test').send({ secret_id: customId });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ secret: 'custom-secret' });
    });

    test('respects missingStatus only for secret_missing while keeping 400 for invalid_secret_id and secret_not_found', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const directories = createTempDirectories();
            const app = createMiddlewareApp(
                SECRET_KEYS.NOVEL,
                { directories, missingStatus: 403 },
                (req, res) => res.json({ secret: req.resolvedSecret }),
            );

            const missingRes = await request(app).post('/test').send({});
            expect(missingRes.status).toBe(403);
            expect(typeof missingRes.body.error).toBe('string');

            const invalidRes = await request(app).post('/test').send({ secret_id: 123 });
            expect(invalidRes.status).toBe(400);
            expect(typeof invalidRes.body.error).toBe('string');

            const notFoundRes = await request(app).post('/test').send({ secret_id: 'missing-id' });
            expect(notFoundRes.status).toBe(400);
            expect(typeof notFoundRes.body.error).toBe('string');
        } finally {
            warnSpy.mockRestore();
        }
    });
});
