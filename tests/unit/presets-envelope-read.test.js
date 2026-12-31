// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { invalidatePresetResourceReads } from '../../public/scripts/lib/preset-resource-invalidation.js';
import { readPresetDocument } from '../../public/scripts/named-resource-read.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import { router as presetsRouter } from '../../src/endpoints/presets.js';
import { getPresetRepo } from '../../src/storage/index.js';
import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../storage/harness/endpoint-harness.js';

function listen(app) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(app);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, baseURL: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
    });
}

function mountPresetsApp() {
    return (app) => {
        app.get('/api/bootstrap/metadata', (req, res) => {
            res.json({ account: req.user.profile.handle });
        });
        app.use('/api/presets', presetsRouter);
    };
}

describe.each(ENDPOINT_HARNESSES)('presets envelope and extension HTTP contract on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: mountPresetsApp(),
        });
    });

    afterEach(async () => {
        resetResourceReads();
        if (harness) await harness.cleanup();
    });

    test('returns full preset in core with hasExtensions false for extensionless, empty, and non-object extensions', async () => {
        const cases = [
            ['NoExt', { temperature: 0.7, top_p: 0.9 }],
            ['EmptyExt', { temperature: 0.5, extensions: {} }],
            ['StringExt', { temperature: 0.6, extensions: 'legacy-value' }],
            ['ArrayExt', { temperature: 0.8, extensions: ['entry'] }],
            ['NullExt', { temperature: 0.4, extensions: null }],
        ];

        for (const [name, preset] of cases) {
            await getPresetRepo().save(harness.handle, 'openai', name, preset);

            const res = await request(harness.server)
                .get('/api/presets/envelope')
                .query({ account: harness.handle, apiId: 'openai', name })
                .expect(200);

            expect(res.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);
            expect(res.body).toEqual({
                core: preset,
                extensionKeys: [],
                hasExtensions: false,
            });

            await request(harness.server)
                .get('/api/presets/envelope')
                .query({ account: harness.handle, apiId: 'openai', name })
                .set('If-None-Match', res.headers.etag)
                .expect(304);

            await request(harness.server)
                .get('/api/presets/extension')
                .query({ account: harness.handle, apiId: 'openai', name, key: '0' })
                .expect(404);
        }
    });

    test('splits extensions, keeps unchanged extension ETags valid across core edits, and leaves legacy /get intact', async () => {
        const preset = {
            temperature: 0.7,
            top_p: 0.95,
            prompts: [{ identifier: 'main', content: 'Hello' }],
            extensions: {
                '': { emptyKey: true },
                alpha_ns: { enabled: true, blob: 'x'.repeat(2048) },
                beta_ns: { count: 42, nested: { ok: true } },
                nullable_ns: null,
                zero_ns: 0,
            },
        };
        await getPresetRepo().save(harness.handle, 'openai', 'Heavy', preset);

        const envelope = await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: harness.handle, apiId: 'openai', name: 'Heavy' })
            .expect(200);

        expect(envelope.body.hasExtensions).toBe(true);
        expect(envelope.body.core).not.toHaveProperty('extensions');
        expect(envelope.body.core).toEqual({
            temperature: 0.7,
            top_p: 0.95,
            prompts: [{ identifier: 'main', content: 'Hello' }],
        });
        expect(envelope.body.extensionKeys.map(entry => entry.key)).toEqual([
            '',
            'alpha_ns',
            'beta_ns',
            'nullable_ns',
            'zero_ns',
        ]);

        const etagByKey = {};
        for (const entry of envelope.body.extensionKeys) {
            const extRes = await request(harness.server)
                .get('/api/presets/extension')
                .query({ account: harness.handle, apiId: 'openai', name: 'Heavy', key: entry.key })
                .expect(200);
            expect(extRes.headers.etag).toBe(entry.etag);
            expect(JSON.parse(extRes.text)).toEqual(preset.extensions[entry.key]);
            etagByKey[entry.key] = entry.etag;

            await request(harness.server)
                .get('/api/presets/extension')
                .query({ account: harness.handle, apiId: 'openai', name: 'Heavy', key: entry.key })
                .set('If-None-Match', entry.etag)
                .expect(304);
        }

        const updatedPreset = { ...preset, temperature: 1.2 };
        await getPresetRepo().save(harness.handle, 'openai', 'Heavy', updatedPreset);

        const afterEnvelope = await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: harness.handle, apiId: 'openai', name: 'Heavy' })
            .expect(200);
        expect(afterEnvelope.headers.etag).not.toBe(envelope.headers.etag);
        expect(afterEnvelope.body.core.temperature).toBe(1.2);
        expect(afterEnvelope.body.extensionKeys).toEqual(envelope.body.extensionKeys);

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Heavy', key: 'alpha_ns' })
            .set('If-None-Match', etagByKey.alpha_ns)
            .expect(304);

        const legacy = await request(harness.server)
            .get('/api/presets/get')
            .query({ account: harness.handle, apiId: 'openai', name: 'Heavy' })
            .expect(200);
        expect(legacy.body).toEqual(updatedPreset);
        expect(legacy.headers.etag).toMatch(/^W\/"[0-9a-f]{64}"$/);

        await request(harness.server)
            .get('/api/presets/get')
            .query({ account: harness.handle, apiId: 'openai', name: 'Heavy' })
            .set('If-None-Match', legacy.headers.etag)
            .expect(304);
    });

    test('validates args, account isolation, missing resources, and missing extension keys', async () => {
        await getPresetRepo().save(harness.handle, 'openai', 'Sample', {
            temperature: 0.7,
            extensions: { present: { ok: true } },
        });

        await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: harness.handle, apiId: 'invalid', name: 'Sample' })
            .expect(400)
            .expect(({ body }) => expect(body.code).toBe('invalid_args'));

        await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: harness.handle, apiId: 'openai' })
            .expect(400)
            .expect(({ body }) => expect(body.code).toBe('invalid_args'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Sample' })
            .expect(400)
            .expect(({ body }) => expect(body.code).toBe('invalid_args'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Sample', key: ['a', 'b'] })
            .expect(400)
            .expect(({ body }) => expect(body.code).toBe('invalid_args'));

        await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: 'other-user', apiId: 'openai', name: 'Missing' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('forbidden'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: 'other-user', apiId: 'openai', name: 'Missing', key: 'present' })
            .expect(403)
            .expect(({ body }) => expect(body.code).toBe('forbidden'));

        await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: harness.handle, apiId: 'openai', name: 'Missing' })
            .expect(404)
            .expect(({ body }) => expect(body.code).toBe('not_found'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Missing', key: 'present' })
            .expect(404)
            .expect(({ body }) => expect(body.code).toBe('not_found'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Sample', key: 'absent' })
            .expect(404)
            .expect(({ body }) => expect(body.code).toBe('not_found'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Sample', key: 'toString' })
            .expect(404)
            .expect(({ body }) => expect(body.code).toBe('not_found'));
    });

    test('POST /api/presets/state/get-batch rejects namespaces longer than 96 characters with 400 instead of silently truncating', async () => {
        const prefix = 'a'.repeat(96);
        await getPresetRepo().save(harness.handle, 'openai', 'Sample', { temperature: 0.7 });
        await getPresetRepo().setState(harness.handle, 'openai', 'Sample', prefix, { marker: 'truncated-target' });

        const res = await request(harness.server)
            .post('/api/presets/state/get-batch')
            .send({
                apiId: 'openai',
                name: 'Sample',
                namespaces: [`${prefix}x`],
            })
            .expect(400);

        expect(String(res.body?.error || '')).toMatch(/96/);
    });

    test('POST /api/presets/state/get-batch returns present states and null for absent namespaces', async () => {
        await getPresetRepo().save(harness.handle, 'openai', 'BatchPreset', { temperature: 0.6 });
        await getPresetRepo().setState(harness.handle, 'openai', 'BatchPreset', 'hit_one', { v: 1 });
        await getPresetRepo().setState(harness.handle, 'openai', 'BatchPreset', 'hit_two', { v: 2 });

        const res = await request(harness.server)
            .post('/api/presets/state/get-batch')
            .send({
                apiId: 'openai',
                name: 'BatchPreset',
                namespaces: ['hit_one', 'miss_a', 'hit_two', 'miss_b'],
            })
            .expect(200);

        expect(res.body).toEqual({
            ok: true,
            data: {
                hit_one: { v: 1 },
                miss_a: null,
                hit_two: { v: 2 },
                miss_b: null,
            },
        });
    });
});

describe('presets envelope invalid JSON handling on fs', () => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode: 'fs',
            mount: mountPresetsApp(),
        });
    });

    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('returns 422 invalid_resource for malformed preset JSON on /envelope and /extension', async () => {
        fs.writeFileSync(path.join(harness.dirs.openAI_Settings, 'Broken.json'), '{not-json');

        await request(harness.server)
            .get('/api/presets/envelope')
            .query({ account: harness.handle, apiId: 'openai', name: 'Broken' })
            .expect(422)
            .expect(({ body }) => expect(body.code).toBe('invalid_resource'));

        await request(harness.server)
            .get('/api/presets/extension')
            .query({ account: harness.handle, apiId: 'openai', name: 'Broken', key: 'alpha' })
            .expect(422)
            .expect(({ body }) => expect(body.code).toBe('invalid_resource'));
    });
});

describe('readPresetDocument browser envelope loader', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetResourceReads();
    });

    test('reads extensionless preset in exactly 1 preset HTTP GET and reassembles heavy preset over real routes', async () => {
        const harness = await makeEndpointHarness({
            mode: 'fs',
            mount: mountPresetsApp(),
        });
        const simple = { temperature: 0.3, top_k: 40 };
        const emptyExt = { temperature: 0.5, extensions: {} };
        const heavy = {
            temperature: 0.8,
            prompts: [{ identifier: 'sys', content: 'hi' }],
            extensions: {
                '': { emptyKey: true },
                first: { a: 1 },
                second: { b: [2, 3] },
                zero: 0,
                empty: null,
            },
        };
        await getPresetRepo().save(harness.handle, 'openai', 'Simple', simple);
        await getPresetRepo().save(harness.handle, 'openai', 'EmptyExt', emptyExt);
        await getPresetRepo().save(harness.handle, 'openai', 'Heavy', heavy);

        const requestedUrls = [];
        const { port } = harness.server.address();
        const baseURL = `http://127.0.0.1:${port}`;
        globalThis.fetch = (input, init) => {
            const url = String(input);
            requestedUrls.push(url);
            return origFetch(new URL(url, baseURL), init);
        };

        try {
            const loadedSimple = await readPresetDocument('openai', 'Simple');
            expect(loadedSimple).toEqual(simple);
            expect(requestedUrls.filter(url => url.startsWith('/api/presets/'))).toHaveLength(1);
            expect(requestedUrls.some(url => url.startsWith('/api/presets/envelope?'))).toBe(true);

            requestedUrls.length = 0;
            const loadedEmptyExt = await readPresetDocument('openai', 'EmptyExt');
            expect(loadedEmptyExt).toEqual(emptyExt);
            expect(requestedUrls.filter(url => url.startsWith('/api/presets/'))).toHaveLength(1);

            requestedUrls.length = 0;
            const loadedHeavy = await readPresetDocument('openai', 'Heavy');
            expect(loadedHeavy).toEqual(heavy);
            expect(JSON.stringify(loadedHeavy)).toBe(JSON.stringify(heavy));
            expect(requestedUrls.filter(url => url.startsWith('/api/presets/envelope?'))).toHaveLength(1);
            expect(requestedUrls.filter(url => url.startsWith('/api/presets/extension?'))).toHaveLength(5);
            expect(requestedUrls.some(url => url.startsWith('/api/presets/get?'))).toBe(false);
        } finally {
            await harness.cleanup();
        }
    });

    test('retries once cleanly when an extension ETag mismatches due to concurrent preset update', async () => {
        let envelopeReads = 0;
        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/presets/envelope', (_req, res) => {
            envelopeReads += 1;
            if (envelopeReads === 1) {
                return res.json({
                    core: { temperature: 0.5 },
                    extensionKeys: [{ key: 'ext_a', etag: 'W/"v1"' }],
                    hasExtensions: true,
                });
            }
            return res.json({
                core: { temperature: 0.9 },
                extensionKeys: [{ key: 'ext_a', etag: 'W/"v2"' }],
                hasExtensions: true,
            });
        });
        app.get('/api/presets/extension', (_req, res) => {
            res.set('ETag', 'W/"v2"');
            return res.json({ version: 2 });
        });

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            const doc = await readPresetDocument('openai', 'Racing');
            expect(doc).toEqual({
                temperature: 0.9,
                extensions: { ext_a: { version: 2 } },
            });
            expect(envelopeReads).toBe(2);
        } finally {
            await closeServer(server);
        }
    });

    test('retries once cleanly when an extension key returns 404 after removal', async () => {
        let envelopeReads = 0;
        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/presets/envelope', (_req, res) => {
            envelopeReads += 1;
            if (envelopeReads === 1) {
                return res.json({
                    core: { temperature: 0.5 },
                    extensionKeys: [{ key: 'removed_ns', etag: 'W/"v1"' }],
                    hasExtensions: true,
                });
            }
            return res.json({
                core: { temperature: 0.8 },
                extensionKeys: [],
                hasExtensions: false,
            });
        });
        app.get('/api/presets/extension', (_req, res) => res.sendStatus(404));

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            const doc = await readPresetDocument('openai', 'Removed');
            expect(doc).toEqual({ temperature: 0.8 });
            expect(envelopeReads).toBe(2);
        } finally {
            await closeServer(server);
        }
    });

    test('throws read_conflict after one retry if conflict persists and surfaces malformed envelopes without fallback', async () => {
        let envelopeReads = 0;
        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/presets/envelope', (_req, res) => {
            envelopeReads += 1;
            return res.json({
                core: { temperature: 0.5 },
                extensionKeys: [{ key: 'ext_a', etag: 'W/"expected"' }],
                hasExtensions: true,
            });
        });
        app.get('/api/presets/extension', (_req, res) => {
            res.set('ETag', 'W/"actual"');
            return res.json({ version: 'other' });
        });

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            await expect(readPresetDocument('openai', 'Conflicted')).rejects.toMatchObject({
                code: 'read_conflict',
                expected: 'W/"expected"',
                actual: 'W/"actual"',
            });
            expect(envelopeReads).toBe(2);
        } finally {
            await closeServer(server);
        }

        resetResourceReads();
        const badApp = express();
        let legacyHits = 0;
        badApp.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        badApp.get('/api/presets/envelope', (_req, res) => res.json({ temperature: 0.5 }));
        badApp.get('/api/presets/get', (_req, res) => {
            legacyHits += 1;
            return res.json({ temperature: 0.5 });
        });

        const badServer = await listen(badApp);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), badServer.baseURL), init);
        try {
            await expect(readPresetDocument('openai', 'Malformed')).rejects.toMatchObject({
                code: 'invalid_resource',
            });
            expect(legacyHits).toBe(0);
        } finally {
            await closeServer(badServer.server);
        }
    });

    test('propagates envelope 404 without retrying', async () => {
        let envelopeReads = 0;
        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/presets/envelope', (_req, res) => {
            envelopeReads += 1;
            return res.sendStatus(404);
        });

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            await expect(readPresetDocument('openai', 'Gone')).rejects.toMatchObject({
                code: 'http_error',
                status: 404,
            });
            expect(envelopeReads).toBe(1);
        } finally {
            await closeServer(server);
        }
    });

    test('re-reads envelope from round 1 when invalidated mid-extension even if the extension ETag is unchanged', async () => {
        let envelopeReads = 0;
        let extensionReads = 0;
        let markExtStarted;
        const extStarted = new Promise((resolve) => { markExtStarted = resolve; });
        let releaseFirstExt;
        const firstExtGate = new Promise((resolve) => { releaseFirstExt = resolve; });

        const app = express();
        app.get('/api/bootstrap/metadata', (_req, res) => res.json({ account: 'tester' }));
        app.get('/api/presets/envelope', (_req, res) => {
            envelopeReads += 1;
            const temperature = envelopeReads === 1 ? 0.5 : 1.2;
            return res.json({
                core: { temperature },
                extensionKeys: [{ key: 'ext_a', etag: 'W/"unchanged"' }],
                hasExtensions: true,
            });
        });
        app.get('/api/presets/extension', async (_req, res) => {
            extensionReads += 1;
            if (extensionReads === 1) {
                markExtStarted();
                await firstExtGate;
                if (res.writableEnded || res.destroyed) return;
            }
            res.set('ETag', 'W/"unchanged"');
            return res.json({ stable: true });
        });

        const { server, baseURL } = await listen(app);
        globalThis.fetch = (input, init) => origFetch(new URL(String(input), baseURL), init);
        try {
            const pending = readPresetDocument('openai', 'CoreChanged');
            await extStarted;
            invalidatePresetResourceReads('openai', 'CoreChanged');
            releaseFirstExt();

            const doc = await pending;
            expect(doc).toEqual({
                temperature: 1.2,
                extensions: { ext_a: { stable: true } },
            });
            expect(envelopeReads).toBe(2);
        } finally {
            releaseFirstExt();
            await closeServer(server);
        }
    });
});
