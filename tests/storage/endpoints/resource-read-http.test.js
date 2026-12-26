import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import request from 'supertest';

import { createPrivateRepresentation, sendPrivateRepresentation, sendResourceReadError } from '../../../src/http-resource-cache.js';
import { router as bootstrapRouter } from '../../../src/endpoints/bootstrap.js';
import { router as cardAppRouter } from '../../../src/endpoints/card-app.js';
import { createSkillsRouter } from '../../../src/endpoints/skills.js';
import { createSkillRepository } from '../../../src/skills/repository.js';
import { read as readCard, stripCharacterMetadata, write as writeCard } from '../../../src/character-card-parser.js';
import { makeEndpointHarness } from '../harness/endpoint-harness.js';

const seedPath = fileURLToPath(new URL('../../../default/content/default_Seraphina.png', import.meta.url));

describe('private resource representations & file reads (FS)', () => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode: 'fs',
            mount(app) {
                app.use('/api', bootstrapRouter);
                app.use('/api/card-app', cardAppRouter);
                app.use('/api/skills', createSkillsRouter({
                    getRepository: () => createSkillRepository(harness.dirs.root),
                    getMemoryIndex: () => null,
                }));
                app.get('/resource', (req, res) => {
                    const representation = createPrivateRepresentation({
                        account: 'u',
                        resource: 'example',
                        text: 'first body',
                        contentType: 'text/plain; charset=utf-8',
                    });
                    sendPrivateRepresentation(req, res, representation);
                });
                app.get('/failure', (req, res) => {
                    sendResourceReadError(res, {
                        code: 'invalid_resource',
                        resource: 'example',
                        detail: 'not valid JSON',
                        status: 422,
                    });
                });
            },
        });
    });

    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('validates a representation before returning 304 and varies validators by account', async () => {
        const first = await request(harness.server)
            .get('/resource')
            .query({ account: 'u' })
            .expect(200);

        expect(first.headers['cache-control']).toBe('private, no-cache, max-age=1');
        expect(first.headers.etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
        expect(first.text).toBe('first body');

        const unchanged = await request(harness.server)
            .get('/resource')
            .query({ account: 'u' })
            .set('If-None-Match', first.headers.etag)
            .expect(304);
        expect(unchanged.text).toBe('');
        expect(unchanged.headers.etag).toBe(first.headers.etag);

        const sameText = createPrivateRepresentation({
            account: 'u', resource: 'example', text: 'first body', contentType: 'text/plain; charset=utf-8',
        });
        const otherAccount = createPrivateRepresentation({
            account: 'other', resource: 'example', text: 'first body', contentType: 'text/plain; charset=utf-8',
        });
        expect(otherAccount.etag).not.toBe(sameText.etag);

        const forbidden = await request(harness.server)
            .get('/resource')
            .query({ account: 'other' })
            .expect(403);
        expect(forbidden.headers['cache-control']).toBe('no-store');
    });

    test('does not cache resource errors or bootstrap metadata', async () => {
        const errRes = await request(harness.server).get('/failure').expect(422);
        expect(errRes.headers['cache-control']).toBe('no-store');
        expect(errRes.body).toMatchObject({ code: 'invalid_resource', resource: 'example' });

        const bootRes = await request(harness.server).get('/api/bootstrap/metadata').expect(200);
        expect(bootRes.headers['cache-control']).toBe('no-store');
        expect(bootRes.body).toMatchObject({
            account: 'u',
            enable_extensions: expect.any(Boolean),
            enable_extensions_auto_update: expect.any(Boolean),
            enable_accounts: expect.any(Boolean),
            request_compression: {
                enabled: expect.any(Boolean),
                minPayloadSize: expect.any(Number),
                maxPayloadSize: expect.any(Number),
                timeout: expect.any(Number),
            },
            secret_state: expect.any(Object),
        });
        expect(bootRes.body).not.toHaveProperty('settings');
        expect(bootRes.body).not.toHaveProperty('characters');
    });

    test('revalidates a CardApp file after an edit', async () => {
        const charDir = path.join(harness.dirs.cardApps, 'Alice');
        fs.mkdirSync(charDir, { recursive: true });
        const filePath = path.join(charDir, 'index.js');
        fs.writeFileSync(filePath, 'export const value = 1;\n');

        const first = await request(harness.server).get('/api/card-app/Alice/index.js').expect(200);
        assert.equal(first.text, 'export const value = 1;\n');
        assert.match(first.headers['cache-control'], /private/);
        assert.match(first.headers['cache-control'], /no-cache/);
        assert.equal(first.headers.vary, 'Cookie');
        assert.ok(first.headers.etag);

        await request(harness.server)
            .get('/api/card-app/Alice/index.js')
            .set('If-None-Match', first.headers.etag)
            .expect(304);

        fs.writeFileSync(filePath, 'export const value = 2;\n');
        const changed = await request(harness.server).get('/api/card-app/Alice/index.js').expect(200);
        assert.equal(changed.text, 'export const value = 2;\n');
        assert.notEqual(changed.headers.etag, first.headers.etag);
    });

    test('lists skill metadata without changing the editor response shape', async () => {
        const skillDir = path.join(harness.dirs.root, 'skills', 'global', 'demo');
        fs.mkdirSync(skillDir, { recursive: true });
        fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: demo skill\n---\n');
        fs.writeFileSync(path.join(skillDir, 'notes.txt'), 'hello');
        fs.writeFileSync(path.join(skillDir, 'asset.bin'), Buffer.from([0, 1, 2, 3]));

        const listing = await request(harness.server).get('/api/skills/global/demo/files').expect(200);
        assert.deepEqual(listing.body.files.map(file => file.path), ['SKILL.md', 'asset.bin', 'notes.txt']);
        assert.equal(listing.body.files.find(file => file.path === 'notes.txt').size, 5);
        assert.equal(listing.body.files.find(file => file.path === 'asset.bin').isBinary, true);
    });

    test('strips embedded card metadata from an avatar display PNG', async () => {
        const seal = fs.readFileSync(seedPath);
        const card = JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: { name: 'Alice', description: 'display', extensions: {} },
        });
        const withMetadata = writeCard(seal, card);
        assert.equal(readCard(withMetadata).includes('Alice'), true);

        const display = stripCharacterMetadata(withMetadata);
        assert.throws(() => readCard(display), /No PNG metadata/);
        assert.notEqual(Buffer.compare(display, withMetadata), 0);
    });
});
