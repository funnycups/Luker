import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as settingsRouter } from '../../../src/endpoints/settings.js';
import { getSettingsRepo } from '../../../src/storage/index.js';

const DOCUMENT = {
    user_name: 'tester',
    extension_settings: {
        example: {
            enabled: true,
            history: { entries: [1, 2, 3] },
            nullable: null,
        },
        'array-namespace': [1, 2],
    },
};

describe.each(ENDPOINT_HARNESSES)('settings field resources on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use('/api/settings', settingsRouter);
            },
        });
        await getSettingsRepo().save(harness.handle, DOCUMENT);
    });

    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('lists one leaf per extension namespace with validators that match field responses', async () => {
        const directory = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle })
            .expect(200);

        expect(directory.body.containers.map(c => ({ path: c.path, keys: [...c.keys].sort() }))).toEqual([
            { path: '', keys: ['extension_settings', 'user_name'] },
            { path: '/extension_settings', keys: ['array-namespace', 'example'] },
        ]);
        const etags = Object.fromEntries(directory.body.fields.map(field => [field.path, field.etag]));
        expect(Object.keys(etags).sort()).toEqual([
            '/extension_settings/array-namespace',
            '/extension_settings/example',
            '/user_name',
        ]);

        const field = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/example' })
            .expect(200);
        expect(field.body).toEqual(DOCUMENT.extension_settings.example);
        expect(field.headers.etag).toBe(etags['/extension_settings/example']);
    });

    test('revalidates unchanged plugin objects and changes only the edited plugin validator', async () => {
        const before = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle })
            .expect(200);
        const beforeEtags = Object.fromEntries(before.body.fields.map(field => [field.path, field.etag]));

        const field = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/example' })
            .expect(200);
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/example' })
            .set('If-None-Match', field.headers.etag)
            .expect(304);

        await getSettingsRepo().save(harness.handle, {
            ...DOCUMENT,
            extension_settings: {
                ...DOCUMENT.extension_settings,
                example: { ...DOCUMENT.extension_settings.example, enabled: false },
            },
        });

        const after = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: harness.handle })
            .expect(200);
        const afterEtags = Object.fromEntries(after.body.fields.map(fieldEntry => [fieldEntry.path, fieldEntry.etag]));

        expect(afterEtags['/extension_settings/example'])
            .not.toBe(beforeEtags['/extension_settings/example']);
        expect(afterEtags['/extension_settings/array-namespace'])
            .toBe(beforeEtags['/extension_settings/array-namespace']);
    });

    test('rejects container and nested paths while allowing whole namespace leaves', async () => {
        const container = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings' })
            .expect(400);
        expect(container.body.code).toBe('invalid_args');
        const nested = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/example/enabled' })
            .expect(400);
        expect(nested.body.code).toBe('invalid_args');
        const index = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/array-namespace/0' })
            .expect(400);
        expect(index.body.code).toBe('invalid_args');
        const objectLeaf = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/example' })
            .expect(200);
        expect(objectLeaf.body).toEqual(DOCUMENT.extension_settings.example);
        const arrayLeaf = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/array-namespace' })
            .expect(200);
        expect(arrayLeaf.body).toEqual([1, 2]);
    });

    test('distinguishes missing and malformed paths', async () => {
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/absent' })
            .expect(404);
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: '/extension_settings/example/absent' })
            .expect(400);
        await request(harness.server)
            .get('/api/settings/field')
            .query({ account: harness.handle, path: 'not-a-pointer' })
            .expect(400);
        const mismatched = await request(harness.server)
            .get('/api/settings/fields')
            .query({ account: 'other' })
            .expect(403);
        expect(mismatched.body.code).toBe('forbidden');
        const mismatchedField = await request(harness.server)
            .get('/api/settings/field')
            .query({ account: 'other', path: '/user_name' })
            .expect(403);
        expect(mismatchedField.body.code).toBe('forbidden');
    });
});

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('settings field resources — FS caching & corruption', () => {
        let harness;

        beforeEach(async () => {
            harness = await makeEndpointHarness({
                mode: 'fs',
                mount: (app) => {
                    app.use('/api/settings', settingsRouter);
                },
            });
            await getSettingsRepo().save(harness.handle, DOCUMENT);
        });

        afterEach(async () => {
            if (harness) await harness.cleanup();
        });

        test('reports a corrupt settings document without replacing it', async () => {
            fs.writeFileSync(path.join(harness.dirs.root, 'settings.json'), '{not json');
            const response = await request(harness.server)
                .get('/api/settings/fields')
                .query({ account: harness.handle })
                .expect(422);
            expect(response.body.code).toBe('invalid_resource');
            expect(fs.readFileSync(path.join(harness.dirs.root, 'settings.json'), 'utf8')).toBe('{not json');
        });

        test('reuses cached representations between /fields and /field without re-reading or re-hashing unchanged fs settings', async () => {
            const directory = await request(harness.server)
                .get('/api/settings/fields')
                .query({ account: harness.handle })
                .expect(200);

            const readFileSpy = jest.spyOn(fs, 'readFileSync');
            const hashSpy = jest.spyOn(crypto, 'createHash');
            try {
                readFileSpy.mockClear();
                hashSpy.mockClear();

                const field = await request(harness.server)
                    .get('/api/settings/field')
                    .query({ account: harness.handle, path: '/extension_settings/example' })
                    .expect(200);
                expect(field.body).toEqual(DOCUMENT.extension_settings.example);

                await request(harness.server)
                    .get('/api/settings/fields')
                    .query({ account: harness.handle })
                    .set('If-None-Match', directory.headers.etag)
                    .expect(304);
                await request(harness.server)
                    .get('/api/settings/field')
                    .query({ account: harness.handle, path: '/extension_settings/example' })
                    .set('If-None-Match', field.headers.etag)
                    .expect(304);

                expect(readFileSpy).not.toHaveBeenCalled();
                expect(hashSpy).not.toHaveBeenCalled();
            } finally {
                readFileSpy.mockRestore();
                hashSpy.mockRestore();
            }
        });

        test('serves field 200 and 304 responses without retaining serialized large field payloads or re-reading fs settings', async () => {
            const largeDocument = {
                ...DOCUMENT,
                large_section: { payload: 'x'.repeat(200_000) },
            };
            await getSettingsRepo().save(harness.handle, largeDocument);

            const directory = await request(harness.server)
                .get('/api/settings/fields')
                .query({ account: harness.handle })
                .expect(200);
            const etags = Object.fromEntries(directory.body.fields.map(f => [f.path, f.etag]));

            const settingsPath = path.resolve(harness.dirs.root, 'settings.json');
            const readFileSpy = jest.spyOn(fs, 'readFileSync');
            const hashSpy = jest.spyOn(crypto, 'createHash');
            const stringifySpy = jest.spyOn(JSON, 'stringify');
            try {
                readFileSpy.mockClear();
                hashSpy.mockClear();

                const field200 = await request(harness.server)
                    .get('/api/settings/field')
                    .query({ account: harness.handle, path: '/large_section' })
                    .expect(200);
                expect(field200.body).toEqual(largeDocument.large_section);
                expect(field200.headers.etag).toBe(etags['/large_section']);
                expect(hashSpy).not.toHaveBeenCalled();

                stringifySpy.mockClear();
                await request(harness.server)
                    .get('/api/settings/field')
                    .query({ account: harness.handle, path: '/large_section' })
                    .set('If-None-Match', field200.headers.etag)
                    .expect(304);
                expect(stringifySpy).not.toHaveBeenCalled();

                const settingsReads = readFileSpy.mock.calls.filter(
                    ([target]) => typeof target === 'string' && path.resolve(target) === settingsPath,
                );
                expect(settingsReads).toHaveLength(0);
                expect(hashSpy).not.toHaveBeenCalled();

                const readResult = await getSettingsRepo().read(harness.handle);
                expect(readResult.cacheEntry.derived.estimatedBytes).toBeLessThan(64 * 1024);
            } finally {
                readFileSpy.mockRestore();
                hashSpy.mockRestore();
                stringifySpy.mockRestore();
            }
        });
    });
}
