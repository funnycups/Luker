import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import {
    CHARACTER_GROUP_IDS,
    CHARACTER_STATIC_GROUPS,
    assembleCharacterRaw,
    buildCharacterSourceView,
    buildGroupedCharacterStructure,
} from '../../src/character-resource-view.js';
import { read as readCard, write as writeCardChunk } from '../../src/character-card-parser.js';
import encodePng from '../../src/png/encode.js';
import extractPng from '../../src/png/extract.js';
import {
    diskCache,
    getCharacterFieldRepresentation,
    getCharacterFieldsDirectoryRepresentation,
    getCharacterGroupRepresentation,
    getCharacterGroupedFieldsDirectoryRepresentation,
    invalidateAllCharacterCaches,
} from '../../src/characters/cache.js';
import { router as charactersRouter } from '../../src/endpoints/characters.js';
import { invalidateCharacterResource, loadCharacterResource } from '../../public/scripts/character/resource-read.js';
import { resetResourceReads } from '../../public/scripts/resource-read.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SEED_PATH = resolve(REPO_ROOT, 'default/content/default_Seraphina.png');
const DEFAULT_CONFIG_PATH = resolve(REPO_ROOT, 'default/config.yaml');

const EXPECTED_CARD_VOLATILE = [
    '/chat',
    '/fav',
    '/data/extensions/fav',
    '/data/extensions/talkativeness',
];

const EXPECTED_CARD_CORE_ROOT = [
    '/name',
    '/description',
    '/personality',
    '/scenario',
    '/first_mes',
    '/mes_example',
    '/avatar',
    '/create_date',
    '/spec',
    '/spec_version',
    '/tags',
    '/creatorcomment',
    '/talkativeness',
];

const EXPECTED_CARD_CORE_DATA = [
    '/data/name',
    '/data/description',
    '/data/personality',
    '/data/scenario',
    '/data/first_mes',
    '/data/mes_example',
    '/data/creator_notes',
    '/data/system_prompt',
    '/data/post_history_instructions',
    '/data/alternate_greetings',
    '/data/group_only_greetings',
    '/data/tags',
    '/data/creator',
    '/data/character_version',
    '/data/nickname',
    '/data/source',
    '/data/creation_date',
    '/data/modification_date',
];

const EXPECTED_CARD_CORE = [
    ...EXPECTED_CARD_CORE_ROOT,
    ...EXPECTED_CARD_CORE_DATA,
];

function buildFullRawCardJson() {
    return `{
  "spec": "chara_card_v2",
  "spec_version": "2.0",
  "name": "Alice",
  "description": "Root desc",
  "personality": "Calm",
  "scenario": "Library",
  "first_mes": "Hello",
  "mes_example": "<START>",
  "avatar": "Alice.png",
  "create_date": "2026-01-01T00:00:00.000Z",
  "tags": ["alpha", "beta"],
  "creatorcomment": "Root note",
  "talkativeness": 0.500,
  "chat": "Alice - 2026-01-01",
  "fav": false,
  "custom_root": { "keep": 1e2 },
  "": { "emptyRoot": true },
  "data": {
    "name": "Alice",
    "description": "Data\\ndescription",
    "personality": "Warm",
    "scenario": "Observatory",
    "first_mes": "Welcome back.",
    "mes_example": "",
    "creator_notes": "Notes here",
    "system_prompt": "Stay concise.",
    "post_history_instructions": "Follow context.",
    "alternate_greetings": ["Hi!", "Greetings."],
    "group_only_greetings": ["Hello group."],
    "tags": ["v2"],
    "creator": "Author",
    "character_version": "1.2",
    "nickname": "Al",
    "source": ["https://example.invalid/card"],
    "creation_date": 1700000000,
    "modification_date": 1700000100.00,
    "custom_data": -0,
    "character_book": { "name": "Lore", "entries": [{ "keys": ["star"], "content": "Bright." }] },
    "assets": [{ "type": "icon", "uri": "ccdefault:", "name": "main", "ext": "png" }],
    "extensions": {
      "fav": true,
      "talkativeness": 0.750,
      "world": "Observatory Lore",
      "depth_prompt": { "prompt": "depth", "depth": 4, "role": "system" },
      "custom_plugin": { "enabled": true, "blob": "keep-me" },
      "ns/with~chars": { "escaped": 1 }
    }
  }
}
`;
}

function seedRawCard(charsDir, name, rawJson) {
    fs.mkdirSync(charsDir, { recursive: true });
    const seed = fs.readFileSync(SEED_PATH);
    const png = writeCardChunk(seed, rawJson);
    const filePath = path.join(charsDir, `${name}.png`);
    fs.writeFileSync(filePath, png);
    return filePath;
}

function seedExactRawV2Card(charsDir, name, rawJson) {
    fs.mkdirSync(charsDir, { recursive: true });
    const seed = fs.readFileSync(SEED_PATH);
    const chunks = extractPng(seed).filter((chunk) => {
        if (chunk.name !== 'tEXt') {
            return true;
        }
        const separator = chunk.data.indexOf(0);
        const keyword = separator < 0
            ? ''
            : Buffer.from(chunk.data.buffer, chunk.data.byteOffset, separator).toString('latin1').toLowerCase();
        return keyword !== 'chara' && keyword !== 'ccv3';
    });
    const base64 = Buffer.from(rawJson, 'utf8').toString('base64');
    chunks.splice(-1, 0, {
        name: 'tEXt',
        data: Buffer.from(`chara\0${base64}`, 'latin1'),
    });
    const filePath = path.join(charsDir, `${name}.png`);
    fs.writeFileSync(filePath, encodePng(chunks));
    return filePath;
}

function textResponse(text, { status = 200, etag = 'W/"ok"', contentType = 'application/json; charset=utf-8' } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        headers: new Headers({ 'content-type': contentType, etag }),
        json: async () => JSON.parse(text),
        text: async () => text,
    };
}

describe('character static groups definition and structure', () => {
    test('defines frozen card-volatile (4) and card-core (31 enumerated pointers) and isolates standalone leaves', () => {
        expect(CHARACTER_GROUP_IDS).toEqual(['card-volatile', 'card-core']);
        expect(Object.isFrozen(CHARACTER_GROUP_IDS)).toBe(true);
        expect(Object.isFrozen(CHARACTER_STATIC_GROUPS)).toBe(true);
        expect(Object.isFrozen(CHARACTER_STATIC_GROUPS['card-volatile'])).toBe(true);
        expect(Object.isFrozen(CHARACTER_STATIC_GROUPS['card-core'])).toBe(true);

        expect(CHARACTER_STATIC_GROUPS['card-volatile']).toEqual(EXPECTED_CARD_VOLATILE);
        expect(CHARACTER_STATIC_GROUPS['card-volatile']).toHaveLength(4);
        expect(CHARACTER_STATIC_GROUPS['card-core']).toEqual(EXPECTED_CARD_CORE);
        expect(CHARACTER_STATIC_GROUPS['card-core']).toHaveLength(31);

        const view = buildCharacterSourceView({ raw: buildFullRawCardJson() });
        const { groups, standaloneFields } = buildGroupedCharacterStructure(view);

        expect([...groups.keys()]).toEqual(['card-volatile', 'card-core']);
        expect(Object.keys(groups.get('card-volatile')).sort()).toEqual([...EXPECTED_CARD_VOLATILE].sort());
        expect(Object.keys(groups.get('card-core')).sort()).toEqual([...EXPECTED_CARD_CORE].sort());

        expect([...standaloneFields].sort()).toEqual([
            '/',
            '/custom_root',
            '/data/assets',
            '/data/character_book',
            '/data/custom_data',
            '/data/extensions/custom_plugin',
            '/data/extensions/depth_prompt',
            '/data/extensions/ns~1with~0chars',
            '/data/extensions/world',
        ].sort());

        // Exact raw JSON slices preserve numeric formatting and escapes.
        expect(groups.get('card-volatile')['/data/extensions/talkativeness']).toBe('0.750');
        expect(groups.get('card-core')['/talkativeness']).toBe('0.500');
        expect(groups.get('card-core')['/data/modification_date']).toBe('1700000100.00');
        expect(groups.get('card-core')['/data/description']).toBe('"Data\\ndescription"');
    });

    test('omits empty groups when none of their fields exist in the card', () => {
        const view = buildCharacterSourceView({
            raw: JSON.stringify({
                name: 'Legacy',
                description: 'V1 body',
                extensions: { keep: true },
            }),
        });
        const { groups, standaloneFields } = buildGroupedCharacterStructure(view);

        expect([...groups.keys()]).toEqual(['card-core']);
        expect(groups.has('card-volatile')).toBe(false);
        expect(Object.keys(groups.get('card-core')).sort()).toEqual(['/description', '/name']);
        expect(standaloneFields).toEqual(['/extensions']);
    });
});

describe('character grouped HTTP endpoints and lossless raw reconstruction', () => {
    let harness;

    afterAll(() => {
        diskCache.dispose();
    });

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode: 'fs',
            handle: crypto.randomUUID(),
            mount: (app) => app.use('/api/characters', charactersRouter),
        });
    });

    afterEach(async () => {
        if (harness) {
            await harness.cleanup();
            harness = null;
        }
    });

    test('reconstructs byte-for-byte identical raw JSON from grouped reads vs ungrouped reads', async () => {
        const rawJson = buildFullRawCardJson();
        const cardPath = seedExactRawV2Card(harness.dirs.characters, 'Alice', rawJson);
        const onDiskRaw = readCard(fs.readFileSync(cardPath));
        expect(onDiskRaw).toBe(rawJson);

        const legacyDir = await request(harness.server)
            .get('/api/characters/fields')
            .query({ account: harness.handle, avatar: 'Alice.png' })
            .expect(200);
        expect(legacyDir.body.groups).toBeUndefined();
        expect(Array.isArray(legacyDir.body.rawLayout)).toBe(true);
        expect(Array.isArray(legacyDir.body.fields)).toBe(true);

        const legacyValues = new Map();
        for (const field of legacyDir.body.fields) {
            const res = await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: 'Alice.png', path: field.path })
                .expect(200);
            expect(res.headers.etag).toBe(field.etag);
            legacyValues.set(field.path, res.text);
        }
        const legacyRaw = assembleCharacterRaw(legacyDir.body.rawLayout, legacyValues);
        expect(legacyRaw).toBe(onDiskRaw);

        const groupedDir = await request(harness.server)
            .get('/api/characters/fields')
            .query({ account: harness.handle, avatar: 'Alice.png', mode: 'grouped' })
            .expect(200);
        expect(groupedDir.headers['cache-control']).toBe('private, no-cache, max-age=1');
        expect(groupedDir.body.groups.map(g => g.id)).toEqual(['card-volatile', 'card-core']);
        expect(groupedDir.body.fields.map(f => f.path).sort()).toEqual([
            '/',
            '/custom_root',
            '/data/assets',
            '/data/character_book',
            '/data/custom_data',
            '/data/extensions/custom_plugin',
            '/data/extensions/depth_prompt',
            '/data/extensions/ns~1with~0chars',
            '/data/extensions/world',
        ].sort());

        const groupedValues = new Map();
        for (const group of groupedDir.body.groups) {
            const res = await request(harness.server)
                .get('/api/characters/group')
                .query({ account: harness.handle, avatar: 'Alice.png', group: group.id })
                .expect(200);
            expect(res.headers['cache-control']).toBe('private, no-cache, max-age=1');
            expect(res.headers.etag).toBe(group.etag);
            expect(res.body.group).toBe(group.id);
            for (const [fieldPath, rawSlice] of Object.entries(res.body.fields)) {
                expect(typeof rawSlice).toBe('string');
                groupedValues.set(fieldPath, rawSlice);
            }
        }
        for (const field of groupedDir.body.fields) {
            const res = await request(harness.server)
                .get('/api/characters/field')
                .query({ account: harness.handle, avatar: 'Alice.png', path: field.path })
                .expect(200);
            expect(res.headers.etag).toBe(field.etag);
            groupedValues.set(field.path, res.text);
        }

        const groupedRaw = assembleCharacterRaw(groupedDir.body.rawLayout, groupedValues);
        expect(groupedRaw).toBe(legacyRaw);
        expect(groupedRaw).toBe(onDiskRaw);

        // Legacy single-field read remains valid even for paths inside static groups.
        const singleCoreField = await request(harness.server)
            .get('/api/characters/field')
            .query({ account: harness.handle, avatar: 'Alice.png', path: '/data/description' })
            .expect(200);
        expect(singleCoreField.text).toBe('"Data\\ndescription"');
    });

    test('editing /chat or /fav changes card-volatile ETag while card-core and /data/character_book return 304', async () => {
        const rawJson = buildFullRawCardJson();
        seedRawCard(harness.dirs.characters, 'Alice', rawJson);

        const dir1 = await request(harness.server)
            .get('/api/characters/fields')
            .query({ account: harness.handle, avatar: 'Alice.png', mode: 'grouped' })
            .expect(200);
        const volatile1 = dir1.body.groups.find(g => g.id === 'card-volatile');
        const core1 = dir1.body.groups.find(g => g.id === 'card-core');
        const book1 = dir1.body.fields.find(f => f.path === '/data/character_book');

        const editedChatJson = rawJson.replace('"Alice - 2026-01-01"', '"Alice - 2026-01-02"');
        const cardPath = seedRawCard(harness.dirs.characters, 'Alice', editedChatJson);
        invalidateAllCharacterCaches(harness.handle, { filePaths: [cardPath], avatars: ['Alice.png'] });

        const dir2 = await request(harness.server)
            .get('/api/characters/fields')
            .query({ account: harness.handle, avatar: 'Alice.png', mode: 'grouped' })
            .expect(200);
        const volatile2 = dir2.body.groups.find(g => g.id === 'card-volatile');
        const core2 = dir2.body.groups.find(g => g.id === 'card-core');
        const book2 = dir2.body.fields.find(f => f.path === '/data/character_book');

        expect(volatile2.etag).not.toBe(volatile1.etag);
        expect(core2.etag).toBe(core1.etag);
        expect(book2.etag).toBe(book1.etag);

        await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: 'Alice.png', group: 'card-core' })
            .set('If-None-Match', core1.etag)
            .expect(304);

        await request(harness.server)
            .get('/api/characters/field')
            .query({ account: harness.handle, avatar: 'Alice.png', path: '/data/character_book' })
            .set('If-None-Match', book1.etag)
            .expect(304);

        const editedFavJson = editedChatJson.replace('"fav": false', '"fav": true');
        seedRawCard(harness.dirs.characters, 'Alice', editedFavJson);
        invalidateAllCharacterCaches(harness.handle, { filePaths: [cardPath], avatars: ['Alice.png'] });

        const dir3 = await request(harness.server)
            .get('/api/characters/fields')
            .query({ account: harness.handle, avatar: 'Alice.png', mode: 'grouped' })
            .expect(200);
        expect(dir3.body.groups.find(g => g.id === 'card-volatile').etag).not.toBe(volatile2.etag);
        expect(dir3.body.groups.find(g => g.id === 'card-core').etag).toBe(core1.etag);
        expect(dir3.body.fields.find(f => f.path === '/data/character_book').etag).toBe(book1.etag);

        await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: 'Alice.png', group: 'card-volatile' })
            .set('If-None-Match', volatile2.etag)
            .expect(200);
    });

    test('enforces 403 account mismatch, 400 invalid group/avatar, 404 missing/empty group, and 422 corrupt card', async () => {
        seedRawCard(harness.dirs.characters, 'Legacy', JSON.stringify({ name: 'Legacy' }));
        fs.writeFileSync(path.join(harness.dirs.characters, 'Corrupt.png'), 'not a png');

        await request(harness.server)
            .get('/api/characters/group')
            .query({ account: 'other-user', avatar: 'Legacy.png', group: 'card-core' })
            .expect(403);

        const badGroup = await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: 'Legacy.png', group: 'unknown-group' })
            .expect(400);
        expect(badGroup.body.code).toBe('invalid_args');

        await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: '../Legacy.png', group: 'card-core' })
            .expect(400);

        const missingCard = await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: 'Missing.png', group: 'card-core' })
            .expect(404);
        expect(missingCard.body.code).toBe('not_found');

        const emptyGroup = await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: 'Legacy.png', group: 'card-volatile' })
            .expect(404);
        expect(emptyGroup.body.code).toBe('not_found');

        const corrupt = await request(harness.server)
            .get('/api/characters/group')
            .query({ account: harness.handle, avatar: 'Corrupt.png', group: 'card-core' })
            .expect(422);
        expect(corrupt.body.code).toBe('invalid_resource');
    });

    test('caches grouped directory and group representations without repeat SHA-256 hashes', () => {
        const raw = buildFullRawCardJson();
        const entry = {
            raw,
            view: buildCharacterSourceView({ raw, account: 'u1', avatar: 'Alice.png' }),
            fieldRepresentations: new Map(),
            fieldsDirectoryRepresentation: null,
        };
        const hashSpy = jest.spyOn(crypto, 'createHash');
        try {
            const groupedDir1 = getCharacterGroupedFieldsDirectoryRepresentation(entry, 'u1', 'Alice.png');
            const core1 = getCharacterGroupRepresentation(entry, 'u1', 'Alice.png', 'card-core');
            const legacyDir1 = getCharacterFieldsDirectoryRepresentation(entry, 'u1', 'Alice.png');
            const field1 = getCharacterFieldRepresentation(entry, 'u1', 'Alice.png', '/data/character_book');
            expect(hashSpy).toHaveBeenCalled();

            hashSpy.mockClear();
            expect(getCharacterGroupedFieldsDirectoryRepresentation(entry, 'u1', 'Alice.png')).toBe(groupedDir1);
            expect(getCharacterGroupRepresentation(entry, 'u1', 'Alice.png', 'card-core')).toBe(core1);
            expect(getCharacterFieldsDirectoryRepresentation(entry, 'u1', 'Alice.png')).toBe(legacyDir1);
            expect(getCharacterFieldRepresentation(entry, 'u1', 'Alice.png', '/data/character_book')).toBe(field1);
            expect(hashSpy).not.toHaveBeenCalled();
        } finally {
            hashSpy.mockRestore();
        }
    });
});

describe('browser loadCharacterResource grouped flow and conflict handling', () => {
    const origFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = origFetch;
        resetResourceReads();
    });

    test('loads a character end-to-end over loopback HTTP using mode=grouped, /group, and /field', async () => {
        const harness = await makeEndpointHarness({
            mode: 'fs',
            handle: 'alice-handle',
            mount: (app) => {
                app.get('/api/bootstrap/metadata', (req, res) => res.json({ account: req.user.profile.handle }));
                app.use('/api/characters', charactersRouter);
            },
        });
        const rawJson = buildFullRawCardJson();
        seedExactRawV2Card(harness.dirs.characters, 'Alice', rawJson);

        const baseURL = `http://127.0.0.1:${harness.server.address().port}`;
        const requests = [];
        globalThis.fetch = async (url, init) => {
            const urlText = String(url);
            const parsed = new URL(urlText, baseURL);
            requests.push(`${parsed.pathname}${parsed.search}`);
            return origFetch(parsed.href, init);
        };

        try {
            const character = await loadCharacterResource('Alice.png');
            expect(character.json_data).toBe(rawJson);
            expect(character.name).toBe('Alice');
            expect(character.data.description).toBe('Data\ndescription');
            expect(character.data.character_book.name).toBe('Lore');
            expect(character.data.extensions.custom_plugin).toEqual({ enabled: true, blob: 'keep-me' });
            expect(character.data.extensions.talkativeness).toBe(0.75);
            expect(requests.some(entry => entry.includes('/api/characters/fields?') && entry.includes('mode=grouped'))).toBe(true);
            expect(requests.some(entry => entry.includes('/api/characters/group?') && entry.includes('group=card-volatile'))).toBe(true);
            expect(requests.some(entry => entry.includes('/api/characters/group?') && entry.includes('group=card-core'))).toBe(true);
            expect(requests.some(entry => entry.includes('/api/characters/field?') && entry.includes('character_book'))).toBe(true);
            expect(requests.some(entry => entry.includes('/api/characters/field?') && entry.includes('description'))).toBe(false);
        } finally {
            harness.server.closeAllConnections?.();
            await harness.cleanup();
        }
    });

    test('raises read_conflict when a card changes between fields?mode=grouped and /group or /field', async () => {
        const rawLayout = [
            '{"name":', { path: '/name' },
            ',"chat":', { path: '/chat' },
            ',"data":{"character_book":', { path: '/data/character_book' }, '}}',
        ];
        let mode = 'group-etag-mismatch';
        let siblingAborted = false;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsed = new URL(String(url), 'http://127.0.0.1');
            if (parsed.pathname === '/api/bootstrap/metadata') {
                return textResponse(JSON.stringify({ account: 'u1' }));
            }
            if (parsed.pathname === '/api/characters/fields') {
                expect(parsed.searchParams.get('mode')).toBe('grouped');
                return textResponse(JSON.stringify({
                    rawLayout,
                    groups: [
                        { id: 'card-volatile', etag: 'W/"vol-1"' },
                        { id: 'card-core', etag: 'W/"core-1"' },
                    ],
                    fields: [{ path: '/data/character_book', etag: 'W/"book-1"' }],
                }), { etag: 'W/"dir-1"' });
            }
            if (parsed.pathname === '/api/characters/meta') {
                return textResponse(JSON.stringify({ date_added: 1, date_last_chat: 0, chat_size: 0 }), { etag: 'W/"meta-1"' });
            }
            if (parsed.pathname === '/api/characters/group') {
                const group = parsed.searchParams.get('group');
                if (group === 'card-volatile') {
                    if (mode === 'group-etag-mismatch') {
                        return textResponse(JSON.stringify({ group, fields: { '/chat': '"new"' } }), { etag: 'W/"vol-2"' });
                    }
                    if (mode === 'group-404') {
                        return textResponse(JSON.stringify({ code: 'not_found' }), { status: 404 });
                    }
                    return textResponse(JSON.stringify({ group, fields: { '/chat': '"old"' } }), { etag: 'W/"vol-1"' });
                }
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        siblingAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            if (parsed.pathname === '/api/characters/field') {
                if (mode === 'field-etag-mismatch') {
                    return textResponse('{"entries":[]}', { etag: 'W/"book-2"' });
                }
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        siblingAborted = true;
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        await expect(loadCharacterResource('Alice.png')).rejects.toMatchObject({
            code: 'read_conflict',
            group: 'card-volatile',
            expected: 'W/"vol-1"',
            actual: 'W/"vol-2"',
        });
        expect(siblingAborted).toBe(true);

        resetResourceReads();
        siblingAborted = false;
        mode = 'group-404';
        await expect(loadCharacterResource('Alice.png')).rejects.toMatchObject({
            code: 'read_conflict',
            group: 'card-volatile',
            expected: 'W/"vol-1"',
            actual: null,
        });
        expect(siblingAborted).toBe(true);

        resetResourceReads();
        siblingAborted = false;
        mode = 'field-etag-mismatch';
        await expect(loadCharacterResource('Alice.png')).rejects.toMatchObject({
            code: 'read_conflict',
            path: '/data/character_book',
            expected: 'W/"book-1"',
            actual: 'W/"book-2"',
        });
        expect(siblingAborted).toBe(true);
    });

    test('invalidateCharacterResource aborts in-flight grouped directory, meta, group, and field reads', async () => {
        const aborted = [];
        let markGroupAndFieldStarted;
        const groupAndFieldStarted = new Promise((resolveStarted) => {
            markGroupAndFieldStarted = resolveStarted;
        });
        let round2Count = 0;

        globalThis.fetch = jest.fn(async (url, init = {}) => {
            const parsed = new URL(String(url), 'http://127.0.0.1');
            if (parsed.pathname === '/api/bootstrap/metadata') {
                return textResponse(JSON.stringify({ account: 'u1' }));
            }
            if (parsed.pathname === '/api/characters/fields') {
                return textResponse(JSON.stringify({
                    rawLayout: ['{"name":', { path: '/name' }, ',"custom":', { path: '/custom' }, '}'],
                    groups: [{ id: 'card-core', etag: 'W/"core"' }],
                    fields: [{ path: '/custom', etag: 'W/"custom"' }],
                }), { etag: 'W/"dir"' });
            }
            if (parsed.pathname === '/api/characters/meta') {
                return textResponse(JSON.stringify({ date_added: 1, date_last_chat: 0, chat_size: 0 }), { etag: 'W/"meta"' });
            }
            if (parsed.pathname === '/api/characters/group' || parsed.pathname === '/api/characters/field') {
                round2Count += 1;
                if (round2Count === 2) {
                    markGroupAndFieldStarted();
                }
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener('abort', () => {
                        aborted.push(parsed.pathname);
                        reject(new DOMException('Aborted', 'AbortError'));
                    }, { once: true });
                });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const loadPromise = loadCharacterResource('Alice.png');
        await groupAndFieldStarted;
        await invalidateCharacterResource('Alice.png');
        await expect(loadPromise).rejects.toThrow();
        expect(new Set(aborted)).toEqual(new Set(['/api/characters/group', '/api/characters/field']));
    });

    test('retries once on transient read_conflict and returns the fresh hydrated character snapshot', async () => {
        const rawLayout = [
            '{"spec":', { path: '/spec' },
            ',"spec_version":', { path: '/spec_version' },
            ',"data":{"name":', { path: '/data/name' },
            ',"first_mes":', { path: '/data/first_mes' },
            ',"extensions":{"plugin":', { path: '/data/extensions/plugin' }, '}}}',
        ];
        let directoryAttempt = 0;

        globalThis.fetch = jest.fn(async (url) => {
            const parsed = new URL(String(url), 'http://127.0.0.1');
            if (parsed.pathname === '/api/bootstrap/metadata') {
                return textResponse(JSON.stringify({ account: 'u1' }));
            }
            if (parsed.pathname === '/api/characters/fields') {
                directoryAttempt += 1;
                const pluginEtag = directoryAttempt === 1 ? 'W/"plugin-v1"' : 'W/"plugin-v2"';
                return textResponse(JSON.stringify({
                    rawLayout,
                    groups: [{ id: 'card-core', etag: 'W/"core-v1"' }],
                    fields: [{ path: '/data/extensions/plugin', etag: pluginEtag }],
                }), { etag: `W/"dir-v${directoryAttempt}"` });
            }
            if (parsed.pathname === '/api/characters/meta') {
                return textResponse(JSON.stringify({ date_added: 1700000000000, date_last_chat: 0, chat_size: 0 }), { etag: 'W/"meta"' });
            }
            if (parsed.pathname === '/api/characters/group') {
                return textResponse(JSON.stringify({
                    group: 'card-core',
                    fields: {
                        '/spec': '"chara_card_v2"',
                        '/spec_version': '"2.0"',
                        '/data/name': '"Alice"',
                        '/data/first_mes': '"Welcome back!"',
                    },
                }), { etag: 'W/"core-v1"' });
            }
            if (parsed.pathname === '/api/characters/field') {
                // Concurrent extension write bumped field validator to v2 before attempt 1 reached round 2.
                return textResponse('{"enabled":true,"version":2}', { etag: 'W/"plugin-v2"' });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const character = await loadCharacterResource('Alice.png');
        expect(directoryAttempt).toBe(2);
        expect(character.name).toBe('Alice');
        expect(character.first_mes).toBe('Welcome back!');
        expect(character.data.extensions.plugin).toEqual({ enabled: true, version: 2 });
    });

    test('invalidateCharacterResource rejects a stale read even when bootstrap is still in flight', async () => {
        let releaseBootstrap;
        const bootstrapGate = new Promise((resolveGate) => {
            releaseBootstrap = resolveGate;
        });

        globalThis.fetch = jest.fn(async (url) => {
            const parsed = new URL(String(url), 'http://127.0.0.1');
            if (parsed.pathname === '/api/bootstrap/metadata') {
                await bootstrapGate;
                return textResponse(JSON.stringify({ account: 'u1' }));
            }
            if (parsed.pathname === '/api/characters/fields') {
                return textResponse(JSON.stringify({
                    rawLayout: ['{"name":', { path: '/name' }, '}'],
                    groups: [{ id: 'card-core', etag: 'W/"core"' }],
                    fields: [],
                }), { etag: 'W/"dir"' });
            }
            if (parsed.pathname === '/api/characters/meta') {
                return textResponse(JSON.stringify({ date_added: 1, date_last_chat: 0, chat_size: 0 }), { etag: 'W/"meta"' });
            }
            if (parsed.pathname === '/api/characters/group') {
                return textResponse(JSON.stringify({ group: 'card-core', fields: { '/name': '"Stale"' } }), { etag: 'W/"core"' });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const staleLoad = loadCharacterResource('Alice.png');
        const invalidatePromise = invalidateCharacterResource('Alice.png');
        releaseBootstrap();
        await invalidatePromise;

        await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('Android view-cache bypass preservation', () => {
    test('keeps rememberCharacterResourceView disabled on Android', () => {
        const cacheUrl = pathToFileURL(resolve(REPO_ROOT, 'src/characters/cache.js')).href;
        const viewUrl = pathToFileURL(resolve(REPO_ROOT, 'src/character-resource-view.js')).href;
        const utilUrl = pathToFileURL(resolve(REPO_ROOT, 'src/util.js')).href;
        const script = `
            Object.defineProperty(process, 'platform', { value: 'android', configurable: true });
            const util = await import(${JSON.stringify(utilUrl)});
            util.setConfigFilePath(${JSON.stringify(DEFAULT_CONFIG_PATH)});
            const cache = await import(${JSON.stringify(cacheUrl)});
            const { buildCharacterSourceView } = await import(${JSON.stringify(viewUrl)});
            const raw = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Alice', description: 'hi' } });
            const entry = {
                raw,
                view: buildCharacterSourceView({ raw, account: 'u1', avatar: 'Alice.png' }),
                fieldRepresentations: new Map(),
                fieldsDirectoryRepresentation: null,
            };
            cache.rememberCharacterResourceView('u1', 'Alice.png', entry);
            const cached = cache.getCachedCharacterResourceView('u1', 'Alice.png');
            cache.diskCache.dispose();
            console.log(JSON.stringify({ isAndroid: cache.isAndroidPlatform(), cached: cached !== undefined }));
        `;
        const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
        });
        const result = JSON.parse(out.trim().split('\n').pop());
        expect(result.isAndroid).toBe(true);
        expect(result.cached).toBe(false);
    });
});
