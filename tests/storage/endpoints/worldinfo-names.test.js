// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as worldInfoRouter } from '../../../src/endpoints/worldinfo.js';
import { router as presetsRouter } from '../../../src/endpoints/presets.js';

describe.each(ENDPOINT_HARNESSES)('Trailing-dot repo names across HTTP endpoints ($name)', ({ mode }) => {
    let harness;
    let uploadsDir;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app, { dirs }) => {
                uploadsDir = path.join(dirs.root, 'wi-uploads');
                fs.mkdirSync(uploadsDir, { recursive: true });
                const upload = multer({
                    storage: multer.diskStorage({
                        destination: (_req, _file, cb) => cb(null, uploadsDir),
                    }),
                }).single('avatar');
                app.use('/api/worldinfo/import', upload);
                app.use('/api/worldinfo', worldInfoRouter);
                app.use('/api/presets', presetsRouter);
            },
        });
    });

    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('worldinfo edit, get, patch, list, and delete round-trip names ending in ellipsis without colliding with stripped sibling', async () => {
        const plainRes = await request(harness.server)
            .post('/api/worldinfo/edit')
            .send({ name: 'Tale', data: { entries: { '0': { uid: 0, content: 'plain' } } } });
        expect(plainRes.status).toBe(200);

        const ellipsisRes = await request(harness.server)
            .post('/api/worldinfo/edit')
            .send({ name: 'Tale...', data: { entries: { '0': { uid: 0, content: 'ellipsis' } } } });
        expect(ellipsisRes.status).toBe(200);

        const listRes = await request(harness.server)
            .get('/api/worldinfo/list')
            .query({ account: harness.handle });
        expect(listRes.status).toBe(200);
        expect(listRes.body.names).toEqual(['Tale', 'Tale...']);

        const getRes = await request(harness.server)
            .get('/api/worldinfo/get')
            .query({ account: harness.handle, name: 'Tale...' });
        expect(getRes.status).toBe(200);
        expect(getRes.body.entries['0'].content).toBe('ellipsis');

        const patchRes = await request(harness.server)
            .post('/api/worldinfo/patch')
            .send({
                name: 'Tale...',
                operations: [{ op: 'replace', path: '/entries/0/content', value: 'patched-ellipsis' }],
            });
        expect(patchRes.status).toBe(200);

        const afterPatch = await request(harness.server)
            .get('/api/worldinfo/get')
            .query({ account: harness.handle, name: 'Tale...' });
        expect(afterPatch.body.entries['0'].content).toBe('patched-ellipsis');

        const plainAfter = await request(harness.server)
            .get('/api/worldinfo/get')
            .query({ account: harness.handle, name: 'Tale' });
        expect(plainAfter.body.entries['0'].content).toBe('plain');

        const delRes = await request(harness.server)
            .post('/api/worldinfo/delete')
            .send({ name: 'Tale...' });
        expect(delRes.status).toBe(200);

        const listAfterDelete = await request(harness.server)
            .get('/api/worldinfo/list')
            .query({ account: harness.handle });
        expect(listAfterDelete.body.names).toEqual(['Tale']);
    });

    test('worldinfo import accepts uploaded filename ending in ellipsis before .json', async () => {
        const res = await request(harness.server)
            .post('/api/worldinfo/import')
            .attach('avatar', Buffer.from(JSON.stringify({ entries: { '0': { uid: 0, content: 'from-file' } } })), 'Story....json');

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ name: 'Story...' });

        const getRes = await request(harness.server)
            .get('/api/worldinfo/get')
            .query({ account: harness.handle, name: 'Story...' });
        expect(getRes.status).toBe(200);
        expect(getRes.body.entries['0'].content).toBe('from-file');
    });

    test('worldinfo edit and patch return 400 with error detail for unsafe or dot-only names', async () => {
        const dotOnly = await request(harness.server)
            .post('/api/worldinfo/edit')
            .send({ name: '...', data: { entries: {} } });
        expect(dotOnly.status).toBe(400);
        expect(typeof dotOnly.body.error).toBe('string');

        const illegalEdit = await request(harness.server)
            .post('/api/worldinfo/edit')
            .send({ name: 'Bad:Name', data: { entries: {} } });
        expect(illegalEdit.status).toBe(400);
        expect(illegalEdit.body.error).toMatch(/sanitize-filename would rewrite/);

        const illegalPatch = await request(harness.server)
            .post('/api/worldinfo/patch')
            .send({ name: 'Bad:Name', operations: [{ op: 'replace', path: '/entries', value: {} }] });
        expect(illegalPatch.status).toBe(400);
        expect(illegalPatch.body.error).toMatch(/sanitize-filename would rewrite/);
    });

    test('presets save, get, patch, state, and delete round-trip names ending in ellipsis without colliding with stripped sibling', async () => {
        const plainSave = await request(harness.server)
            .post('/api/presets/save')
            .send({ apiId: 'openai', name: 'Style', preset: { temperature: 0.7 } });
        expect(plainSave.status).toBe(200);

        const ellipsisSave = await request(harness.server)
            .post('/api/presets/save')
            .send({ apiId: 'openai', name: 'Style...', preset: { temperature: 1.1 } });
        expect(ellipsisSave.status).toBe(200);
        expect(ellipsisSave.body).toEqual({ name: 'Style...' });

        const patchRes = await request(harness.server)
            .post('/api/presets/patch')
            .send({
                apiId: 'openai',
                name: 'Style...',
                operations: [{ op: 'replace', path: '/temperature', value: 1.2 }],
            });
        expect(patchRes.status).toBe(200);

        const getRes = await request(harness.server)
            .get('/api/presets/get')
            .query({ account: harness.handle, apiId: 'openai', name: 'Style...' });
        expect(getRes.status).toBe(200);
        expect(getRes.body.temperature).toBe(1.2);

        const plainGet = await request(harness.server)
            .get('/api/presets/get')
            .query({ account: harness.handle, apiId: 'openai', name: 'Style' });
        expect(plainGet.status).toBe(200);
        expect(plainGet.body.temperature).toBe(0.7);

        const delRes = await request(harness.server)
            .post('/api/presets/delete')
            .send({ apiId: 'openai', name: 'Style...' });
        expect(delRes.status).toBe(200);

        const plainStillThere = await request(harness.server)
            .get('/api/presets/get')
            .query({ account: harness.handle, apiId: 'openai', name: 'Style' });
        expect(plainStillThere.status).toBe(200);
        expect(plainStillThere.body.temperature).toBe(0.7);
    });
});
