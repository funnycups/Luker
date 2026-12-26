import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import assert from 'node:assert/strict';
import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { diskCache } from '../../../src/characters/cache.js';
import { router as charactersRouter } from '../../../src/endpoints/characters.js';
import { write as writeCardChunk, read as readCard } from '../../../src/character-card-parser.js';
import { getChatRepo } from '../../../src/storage/index.js';
import { assembleCharacterRaw } from '../../../src/character-resource-view.js';
import { assembleRuntimeCharacter } from '../../../public/scripts/character/runtime-projection.js';

const seedPath = fileURLToPath(new URL('../../../default/content/default_Seraphina.png', import.meta.url));

function seedCard(charsDir, name, card) {
    fs.mkdirSync(charsDir, { recursive: true });
    const seed = fs.readFileSync(seedPath);
    const png = writeCardChunk(seed, JSON.stringify(card));
    fs.writeFileSync(path.join(charsDir, `${name}.png`), png);
}

const V1_CARD = {
    name: 'Legacy Alice',
    description: 'A V1 card',
    personality: 'Steady',
    scenario: '',
    first_mes: 'Old greeting',
    mes_example: '',
    extensions: { legacy_fixture: { keep: true } },
};

const CARD = {
    spec: 'chara_card_v2',
    spec_version: '2.0',
    data: {
        name: 'Alice',
        description: 'A description',
        personality: 'Calm',
        scenario: 'A room',
        first_mes: 'Hello',
        mes_example: '',
        tags: ['one', 'two'],
        extensions: {
            cache_fixture: {
                enabled: true,
                history: { entries: Array.from({ length: 8 }, (_, index) => ({ index, text: `entry ${index}` })) },
            },
            depth_prompt: { prompt: 'depth', depth: 4, role: 'system' },
        },
        character_book: {
            name: 'embedded',
            entries: [{ keys: ['k'], content: 'book text', enabled: true }],
        },
    },
    unknown_root: { keep: [1, 2, 3] },
};

describe.each(ENDPOINT_HARNESSES)('character /meta chat statistics parity on $name', ({ mode }) => {
    afterAll(() => { diskCache.dispose(); });
    let harness;
    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            handle: randomUUID(),
            mount: (app) => app.use('/api/characters', charactersRouter),
        });
        seedCard(harness.dirs.characters, 'Alice', CARD);
    });
    afterEach(async () => {
        if (harness) await harness.cleanup();
    });

    test('updates /meta when chat statistics change while keeping /fields 304 and zero ChatRepo reads on /fields and /field', async () => {
        const firstDir = await request(harness.server)
            .get('/api/characters/fields')
            .query({ account: harness.handle, avatar: 'Alice.png' })
            .expect(200);
        const firstMeta = await request(harness.server)
            .get('/api/characters/meta')
            .query({ account: harness.handle, avatar: 'Alice.png' })
            .expect(200);
        assert.equal(firstMeta.body.date_last_chat, 0);

        await getChatRepo().save(harness.handle, 'Alice', 'chat', {}, [], null);

        const secondMeta = await request(harness.server)
            .get('/api/characters/meta')
            .query({ account: harness.handle, avatar: 'Alice.png' })
            .expect(200);
        assert.notEqual(secondMeta.headers.etag, firstMeta.headers.etag);
        assert.ok(secondMeta.body.date_last_chat > 0);

        const listSpy = jest.spyOn(getChatRepo(), 'listForCharacter');
        const hashSpy = jest.spyOn(crypto, 'createHash');
        try {
            await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'Alice.png' })
                .set('If-None-Match', firstDir.headers.etag)
                .expect(304);

            await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: 'Alice.png', path: '/data/description' })
                .expect(200);

            expect(listSpy).not.toHaveBeenCalled();
            expect(hashSpy).not.toHaveBeenCalled();
        } finally {
            listSpy.mockRestore();
            hashSpy.mockRestore();
        }
    });
});

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('character PNG field reads, patching & caching (FS)', () => {
        afterAll(() => { diskCache.dispose(); });
        let harness;
        beforeEach(async () => {
            harness = await makeEndpointHarness({
                mode: 'fs',
                handle: randomUUID(),
                mount: (app) => app.use('/api/characters', charactersRouter),
            });
            seedCard(harness.dirs.characters, 'Alice', CARD);
        });
        afterEach(async () => {
            if (harness) await harness.cleanup();
        });

        test('reconstructs V2 and V1 cards from field resources, runtime meta, and shared local projection', async () => {
            seedCard(harness.dirs.characters, 'Legacy', V1_CARD);

            for (const avatar of ['Alice.png', 'Legacy.png']) {
                const [directoryResponse, metaResponse] = await Promise.all([
                    request(harness.server)
                        .get('/api/characters/fields')
                        .query({ account: harness.handle, avatar })
                        .expect(200),
                    request(harness.server)
                        .get('/api/characters/meta')
                        .query({ account: harness.handle, avatar })
                        .expect(200),
                ]);
                const directory = directoryResponse.body;
                assert.equal(directory.projection, undefined);
                assert.ok(Array.isArray(directory.rawLayout));
                assert.ok(Array.isArray(directory.fields));
                assert.equal(typeof metaResponse.body.date_added, 'number');
                assert.equal(typeof metaResponse.body.date_last_chat, 'number');
                assert.equal(typeof metaResponse.body.chat_size, 'number');
                assert.equal(typeof metaResponse.headers.etag, 'string');

                const values = new Map();
                for (const field of directory.fields) {
                    const fieldResponse = await request(harness.server)
                        .get('/api/characters/field')
                        .query({ account: harness.handle, avatar, path: field.path })
                        .expect(200);
                    assert.equal(fieldResponse.headers.etag, field.etag);
                    assert.equal(fieldResponse.type, 'application/json');
                    values.set(field.path, fieldResponse.text);
                }

                const raw = assembleCharacterRaw(directory.rawLayout, values);
                const legacyResponse = await request(harness.server)
                    .post('/api/characters/get')
                    .send({ avatar_url: avatar })
                    .expect(200);
                assert.equal(raw, legacyResponse.body.json_data);
                assert.equal(raw, readCard(fs.readFileSync(path.join(harness.dirs.characters, avatar))));

                const rebuilt = assembleRuntimeCharacter({
                    parsed: JSON.parse(raw),
                    raw,
                    avatar,
                    meta: metaResponse.body,
                });
                assert.deepEqual(JSON.parse(JSON.stringify(rebuilt)), legacyResponse.body);
                assert.deepEqual(Object.keys(rebuilt), Object.keys(legacyResponse.body));
            }
        });

        test('persists data-only patches, preserves extensions/unknown roots, and keeps unchanged field validators', async () => {
            const beforeGet = await request(harness.server)
                .post('/api/characters/get')
                .send({ avatar_url: 'Alice.png' })
                .expect(200);
            const first = await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'Alice.png' })
                .expect(200);
            const beforeEtags = new Map(first.body.fields.map(field => [field.path, field.etag]));

            await request(harness.server)
                .post('/api/characters/patch')
                .send({
                    avatar_url: 'Alice.png',
                    operations: [{ op: 'add', path: '/data/description', value: 'changed' }],
                })
                .expect(200);

            const afterGet = await request(harness.server)
                .post('/api/characters/get')
                .send({ avatar_url: 'Alice.png' })
                .expect(200);
            assert.equal(afterGet.body.data.description, 'changed');
            assert.deepEqual(afterGet.body.data.extensions, beforeGet.body.data.extensions);
            assert.deepEqual(afterGet.body.data.character_book, beforeGet.body.data.character_book);
            assert.deepEqual(afterGet.body.unknown_root, { keep: [1, 2, 3] });

            const second = await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'Alice.png' })
                .expect(200);
            const afterEtags = new Map(second.body.fields.map(field => [field.path, field.etag]));
            assert.notEqual(afterEtags.get('/data/description'), beforeEtags.get('/data/description'));
            assert.equal(afterEtags.get('/data/extensions/cache_fixture'), beforeEtags.get('/data/extensions/cache_fixture'));
            assert.equal(afterEtags.get('/data/character_book'), beforeEtags.get('/data/character_book'));
        });

        test('rejects extension, non-data, empty name, and prototype-pollution patch paths', async () => {
            for (const op of [
                { op: 'add', path: '/data/extensions/cache_fixture/enabled', value: false },
                { op: 'add', path: '/unknown', value: true },
                { op: 'add', path: '/data/name', value: '   ' },
                { op: 'add', path: '/data/__proto__/polluted', value: true },
            ]) {
                await request(harness.server)
                    .post('/api/characters/patch')
                    .send({ avatar_url: 'Alice.png', operations: [op] })
                    .expect(400);
            }

            const current = await request(harness.server)
                .post('/api/characters/get')
                .send({ avatar_url: 'Alice.png' })
                .expect(200);
            assert.equal(current.body.data.name, 'Alice');
            assert.equal(current.body.data.extensions.cache_fixture.enabled, true);
            assert.equal({}.polluted, undefined);
        });

        test('distinguishes missing vs unreadable cards, enforces /meta scope, and validates field paths', async () => {
            await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'Missing.png' })
                .expect(404);

            fs.writeFileSync(path.join(harness.dirs.characters, 'Broken.png'), 'not a png');
            const broken = await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'Broken.png' })
                .expect(422);
            assert.equal(broken.body.code, 'invalid_resource');

            await request(harness.server)
                .get('/api/characters/meta')
                .query({ account: 'wrong-account', avatar: 'Alice.png' })
                .expect(403);
            await request(harness.server)
                .get('/api/characters/meta')
                .query({ account: harness.handle, avatar: 'Missing.png' })
                .expect(404);
            await request(harness.server)
                .get('/api/characters/meta')
                .query({ account: harness.handle, avatar: '../Alice.png' })
                .expect(400);

            await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: 'Alice.png', path: '/missing' })
                .expect(404);
            await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: 'Alice.png', path: '/data' })
                .expect(400);
        });

        test.each([
            [' Alice', 'Alice'],
            ['Alice:Prime', 'AlicePrime'],
        ])('reads and patches the exact existing filename %s without aliasing its sibling', async (name, sibling) => {
            seedCard(harness.dirs.characters, sibling, CARD);
            seedCard(harness.dirs.characters, name, {
                ...CARD,
                data: { ...CARD.data, description: 'Exact filename target' },
            });
            const siblingPath = path.join(harness.dirs.characters, `${sibling}.png`);
            const siblingBytes = fs.readFileSync(siblingPath);

            const readRes = await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: `${name}.png`, path: '/data/description' })
                .expect(200);
            assert.equal(JSON.parse(readRes.text), 'Exact filename target');

            await request(harness.server)
                .post('/api/characters/patch')
                .send({
                    avatar_url: `${name}.png`,
                    operations: [{ op: 'replace', path: '/data/description', value: 'Patched exact target' }],
                })
                .expect(200);
            const saved = JSON.parse(readCard(fs.readFileSync(path.join(harness.dirs.characters, `${name}.png`))));
            assert.equal(saved.data.description, 'Patched exact target');
            assert.deepEqual(fs.readFileSync(siblingPath), siblingBytes);
        });

        test('reads an advertised field whose root property name is empty', async () => {
            seedCard(harness.dirs.characters, 'EmptyKey', { ...CARD, '': { preserved: true } });
            const directory = await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'EmptyKey.png' })
                .expect(200);
            const field = directory.body.fields.find(candidate => candidate.path === '/');
            assert.ok(field);
            const response = await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: 'EmptyKey.png', path: '/' })
                .expect(200);
            assert.equal(response.headers.etag, field.etag);
            assert.deepEqual(response.body, { preserved: true });
        });

        test.each(['../Alice.png', '/Alice.png', '.', '..'])('rejects unsafe avatar path %s without mutating cards', async avatar => {
            const before = fs.readFileSync(path.join(harness.dirs.characters, 'Alice.png'));
            await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar })
                .expect(400);
            await request(harness.server)
                .post('/api/characters/patch')
                .send({ avatar_url: avatar, operations: [{ op: 'replace', path: '/data/description', value: 'escaped' }] })
                .expect(400);
            assert.deepEqual(fs.readFileSync(path.join(harness.dirs.characters, 'Alice.png')), before);
        });

        test('reuses cached representations across /fields and /field when unchanged', async () => {
            const directory = await request(harness.server)
                .get('/api/characters/fields')
                .query({ account: harness.handle, avatar: 'Alice.png' })
                .expect(200);
            const meta = await request(harness.server)
                .get('/api/characters/meta')
                .query({ account: harness.handle, avatar: 'Alice.png' })
                .expect(200);

            const hashSpy = jest.spyOn(crypto, 'createHash');
            try {
                hashSpy.mockClear();

                const field = await request(harness.server)
                    .get('/api/characters/field')
                    .query({ account: harness.handle, avatar: 'Alice.png', path: '/data/description' })
                    .expect(200);
                expect(JSON.parse(field.text)).toBe(CARD.data.description);

                await request(harness.server)
                    .get('/api/characters/fields')
                    .query({ account: harness.handle, avatar: 'Alice.png' })
                    .set('If-None-Match', directory.headers.etag)
                    .expect(304);

                expect(hashSpy).not.toHaveBeenCalled();

                await request(harness.server)
                    .get('/api/characters/meta')
                    .query({ account: harness.handle, avatar: 'Alice.png' })
                    .set('If-None-Match', meta.headers.etag)
                    .expect(304);
            } finally {
                hashSpy.mockRestore();
            }
        });
    });
}
