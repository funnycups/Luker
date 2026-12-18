import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

jest.unstable_mockModule('../public/script.js', () => ({
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), ''),
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(),
    POPUP_RESULT: { AFFIRMATIVE: 1, CANCELLED: 0, CUSTOM1: 2, CUSTOM2: 3 },
    POPUP_TYPE: { TEXT: 1, DISPLAY: 4 },
}));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({
    renderTemplateAsync: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    humanFileSize: (size) => `${size} B`,
}));

import { ENDPOINT_HARNESSES, makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as mediaRouter } from '../src/endpoints/media-cleanup.js';
import { appendMediaAttribution } from '../src/endpoints/media-attribution.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';
import { diskCache } from '../src/characters/cache.js';
import { getChatRepo, getWorldInfoRepo } from '../src/storage/index.js';
import { ChatRepo } from '../src/storage/repositories/chat-repo.js';

const { fetchMediaDeletionCandidates } = await import('../public/scripts/media-deletion-dialog.js');

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function writeCard(dir, avatarFile, { name, world = '', characterBook = undefined } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    const data = {
        name,
        description: '',
        extensions: world ? { world } : {},
    };
    if (characterBook !== undefined) {
        data.character_book = characterBook;
    }
    const card = { spec: 'chara_card_v2', spec_version: '2.0', name, data };
    fs.writeFileSync(path.join(dir, avatarFile), writeCardChunk(SEED_BUFFER, JSON.stringify(card)));
}

function writeImage(userRoot, clientPath, bytes = 8) {
    const diskPath = path.join(userRoot, clientPath);
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    fs.writeFileSync(diskPath, Buffer.alloc(bytes));
    return diskPath;
}

async function seedWorld(handle, name) {
    await getWorldInfoRepo().save(handle, name, {
        entries: {
            0: { uid: 0, key: ['lore'], content: `World ${name}` },
        },
    });
}

describe.each(ENDPOINT_HARNESSES)('batched media & bound-lorebook deletion candidates on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => { app.use('/api/media', mediaRouter); },
        });
        fs.mkdirSync(harness.dirs.userImages, { recursive: true });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(() => {
        diskCache.dispose();
    });

    test('scope=characters aggregates deduplicated media, byAvatar, and boundLorebooks across multiple characters', async () => {
        await seedWorld(harness.handle, 'Realm One');
        await seedWorld(harness.handle, 'Realm Two');
        await seedWorld(harness.handle, 'Imported World');

        writeCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: '  Imported  World  ',
            characterBook: { name: 'Imported World', entries: [{ keys: ['k'], content: 'v' }] },
        });
        writeCard(harness.dirs.characters, 'Bob.png', {
            name: 'Bob',
            world: 'Realm Two',
        });

        writeImage(harness.dirs.root, '/user/images/Alice/a1.png', 16);
        writeImage(harness.dirs.root, '/user/images/Alice/side.png', 12);
        writeImage(harness.dirs.root, '/user/images/Alice/attr.png', 20);
        writeImage(harness.dirs.root, '/user/images/Shared/common.png', 32);
        writeImage(harness.dirs.root, '/characters/Alice/smile.png', 10);
        writeImage(harness.dirs.root, '/user/images/Bob/b1.png', 24);

        const chatRepo = getChatRepo();
        await chatRepo.save(
            harness.handle,
            'Alice',
            'main',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: '  Realm  One  ' } },
            [{ name: 'Alice', mes: '<img src="/user/images/Shared/common.png"><img src="/user/images/Alice/a1.png">' }],
            null,
        );
        await appendMediaAttribution(
            { profile: { handle: harness.handle }, directories: harness.dirs },
            { char_dir: 'Alice', chat_name: 'main' },
            '/user/images/Alice/attr.png',
            'Alice',
        );
        await chatRepo.save(
            harness.handle,
            'Alice',
            'side',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: ['Realm One', 'Missing Book'] } },
            [{ name: 'Alice', mes: '<img src="/user/images/Alice/side.png">' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Bob',
            'solo',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: { world_info: 'Realm Two' } },
            [{ name: 'Bob', mes: '<img src="/user/images/Shared/common.png">' }],
            null,
        );

        const chatGetSpy = jest.spyOn(ChatRepo.prototype, 'get');

        const response = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Alice.png', 'Bob.png'], includeChats: true })
            .expect(200);

        // Each chat is read at most once (no separate extra read for bound lorebooks).
        expect(chatGetSpy).toHaveBeenCalledTimes(3);

        const imageItems = response.body.groups.find(g => g.kind === 'image')?.items ?? [];
        const spriteItems = response.body.groups.find(g => g.kind === 'sprite')?.items ?? [];
        expect(imageItems.map(i => i.path)).toEqual([
            '/user/images/Alice/a1.png',
            '/user/images/Alice/attr.png',
            '/user/images/Alice/side.png',
            '/user/images/Bob/b1.png',
            '/user/images/Shared/common.png',
        ]);
        expect(spriteItems.map(i => i.path)).toEqual([
            '/characters/Alice/smile.png',
        ]);
        expect(response.body.notes).toEqual([]);
        expect(response.body.byAvatar).toEqual({
            'Alice.png': [
                '/characters/Alice/smile.png',
                '/user/images/Alice/a1.png',
                '/user/images/Alice/attr.png',
                '/user/images/Alice/side.png',
                '/user/images/Shared/common.png',
            ],
            'Bob.png': [
                '/user/images/Bob/b1.png',
                '/user/images/Shared/common.png',
            ],
        });
        expect(response.body.boundLorebooks).toEqual({
            chatBound: [
                { name: 'Realm One', chats: ['main', 'side'], avatar: 'Alice.png' },
                { name: 'Realm Two', chats: ['solo'], avatar: 'Bob.png' },
            ],
            characterImported: [
                { name: 'Imported World', avatar: 'Alice.png' },
            ],
        });
        // Response never leaks full chat message payloads.
        expect(JSON.stringify(response.body)).not.toContain('<img src=');
    });

    test('scope=characters passes excludeAvatars=avatars so two batch-deleted cards sharing a folder are NOT blocked unless a survivor shares it', async () => {
        writeCard(harness.dirs.characters, 'TwinA.png', { name: 'Twin' });
        writeCard(harness.dirs.characters, 'TwinB.png', { name: 'Twin' });
        writeImage(harness.dirs.root, '/user/images/Twin/pic.png', 10);
        writeImage(harness.dirs.root, '/characters/Twin/pose.png', 14);

        const bothRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['TwinA.png', 'TwinB.png'] })
            .expect(200);

        expect(bothRes.body.notes).toEqual([]);
        expect(bothRes.body.groups.flatMap(g => g.items.map(i => i.path))).toEqual([
            '/user/images/Twin/pic.png',
            '/characters/Twin/pose.png',
        ]);
        expect(bothRes.body.byAvatar).toEqual({
            'TwinA.png': ['/characters/Twin/pose.png', '/user/images/Twin/pic.png'],
            'TwinB.png': ['/characters/Twin/pose.png', '/user/images/Twin/pic.png'],
        });

        // Adding a surviving third card with the same folder name blocks the shared folder scan.
        writeCard(harness.dirs.characters, 'TwinSurvivor.png', { name: 'Twin' });

        const guardedRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['TwinA.png', 'TwinB.png'] })
            .expect(200);

        expect(guardedRes.body.groups).toEqual([]);
        expect(guardedRes.body.notes).toEqual(['same_name_shared_folder_skipped']);
        expect(guardedRes.body.byAvatar).toEqual({
            'TwinA.png': [],
            'TwinB.png': [],
        });
    });

    test('scope=characters with includeChats=false skips chat media and chatBound lorebooks while preserving owned folders and characterImported', async () => {
        await seedWorld(harness.handle, 'Shared Book');
        await seedWorld(harness.handle, 'Chat Only Book');

        writeCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'Shared Book',
            characterBook: { name: 'Shared Book', entries: [{ keys: ['k'], content: 'v' }] },
        });
        writeImage(harness.dirs.root, '/user/images/Alice/gallery.png', 10);
        writeImage(harness.dirs.root, '/characters/Alice/happy.png', 8);
        writeImage(harness.dirs.root, '/user/images/misc/chat-only.png', 12);

        await getChatRepo().save(
            harness.handle,
            'Alice',
            'main',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: ['Shared Book', 'Chat Only Book'] } },
            [{ name: 'Alice', mes: '<img src="/user/images/misc/chat-only.png">' }],
            null,
        );

        const chatGetSpy = jest.spyOn(ChatRepo.prototype, 'get');

        const withoutChats = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Alice.png'], includeChats: false })
            .expect(200);

        expect(chatGetSpy).not.toHaveBeenCalled();
        expect(withoutChats.body).toEqual({
            groups: [
                { kind: 'image', items: [{ path: '/user/images/Alice/gallery.png', size: 10 }] },
                { kind: 'sprite', items: [{ path: '/characters/Alice/happy.png', size: 8 }] },
            ],
            notes: [],
            byAvatar: {
                'Alice.png': ['/characters/Alice/happy.png', '/user/images/Alice/gallery.png'],
            },
            boundLorebooks: {
                chatBound: [],
                characterImported: [{ name: 'Shared Book', avatar: 'Alice.png' }],
            },
        });

        // When includeChats=true, Shared Book appears in chatBound and is not duplicated in characterImported.
        const withChats = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Alice.png'], includeChats: true })
            .expect(200);

        expect(withChats.body.boundLorebooks).toEqual({
            chatBound: [
                { name: 'Chat Only Book', chats: ['main'], avatar: 'Alice.png' },
                { name: 'Shared Book', chats: ['main'], avatar: 'Alice.png' },
            ],
            characterImported: [],
        });
    });

    test('scope=characters deduplicates repeated avatars and rejects invalid/empty/traversal payloads with 400', async () => {
        await seedWorld(harness.handle, 'Realm One');
        writeCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'Realm One',
            characterBook: { name: 'Realm One', entries: [] },
        });
        writeImage(harness.dirs.root, '/user/images/Alice/pic.png', 10);

        const dupRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Alice.png', 'Alice.png'] })
            .expect(200);

        expect(dupRes.body).toEqual({
            groups: [{ kind: 'image', items: [{ path: '/user/images/Alice/pic.png', size: 10 }] }],
            notes: [],
            byAvatar: { 'Alice.png': ['/user/images/Alice/pic.png'] },
            boundLorebooks: {
                chatBound: [],
                characterImported: [{ name: 'Realm One', avatar: 'Alice.png' }],
            },
        });

        for (const badPayload of [
            { scope: 'characters' },
            { scope: 'characters', avatars: 'Alice.png' },
            { scope: 'characters', avatars: [] },
            { scope: 'characters', avatars: [''] },
            { scope: 'characters', avatars: [123] },
            { scope: 'characters', avatars: ['../Alice.png'] },
            { scope: 'characters', avatars: ['sub/Alice.png'] },
            { scope: 'characters', avatars: ['sub\\Alice.png'] },
            { scope: 'characters', avatars: ['..'] },
            { scope: 'characters', avatars: ['Alice.png\0'] },
            { scope: 'characters', avatars: ['Alice.png'], includeChats: 'false' },
        ]) {
            await request(harness.server)
                .post('/api/media/deletion-candidates')
                .send(badPayload)
                .expect(400);
        }
    });

    test('missing and unreadable cards fail closed without leaking root directories or crashing', async () => {
        writeCard(harness.dirs.characters, 'Alice.png', { name: 'Alice' });
        writeImage(harness.dirs.root, '/user/images/Alice/a.png', 8);
        writeImage(harness.dirs.root, '/user/images/unrelated/keep.png', 8);
        // Unreadable/corrupt PNG card on disk
        fs.writeFileSync(path.join(harness.dirs.characters, 'Corrupt.png'), Buffer.from('not-a-valid-png'));

        // Corrupt surviving card blocks Alice's folder cascade (fail-closed).
        const guardedRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Alice.png'] })
            .expect(200);
        expect(guardedRes.body.groups).toEqual([]);
        expect(guardedRes.body.notes).toEqual(['same_name_shared_folder_skipped']);

        // Missing or corrupt card passed as target itself does not crash and never scans root folders.
        const targetRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Corrupt.png', 'Missing.png'] })
            .expect(200);
        expect(targetRes.body).toEqual({
            groups: [],
            notes: [],
            byAvatar: {
                'Corrupt.png': [],
                'Missing.png': [],
            },
            boundLorebooks: {
                chatBound: [],
                characterImported: [],
            },
        });
    });

    test('single scope=character and scope=chat stay backward compatible and include boundLorebooks when applicable', async () => {
        await seedWorld(harness.handle, 'Solo Book');
        await seedWorld(harness.handle, 'Imported Solo');
        await seedWorld(harness.handle, 'Group Book');

        writeCard(harness.dirs.characters, 'Plain.png', { name: 'Plain' });
        writeCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'Imported Solo',
            characterBook: { name: 'Imported Solo', entries: [{ keys: ['k'], content: 'v' }] },
        });
        writeImage(harness.dirs.root, '/user/images/Alice/pic.png', 8);

        await getChatRepo().save(
            harness.handle,
            'Alice',
            'main',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'Solo Book' } },
            [{ name: 'Alice', mes: '<img src="/user/images/Alice/pic.png">' }],
            null,
        );
        await getChatRepo().save(
            harness.handle,
            'Plain',
            'plain-chat',
            { user_name: 'tester', character_name: 'Plain', chat_metadata: { world_info: 'NonExistent' } },
            [{ name: 'Plain', mes: 'hello' }],
            null,
        );
        await getChatRepo().save(
            harness.handle,
            '',
            'group-nightly',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'Group Book' } },
            [{ name: 'Alice', mes: 'hi' }],
            null,
            { isGroup: true, groupId: 'group-nightly' },
        );

        // Plain card without lorebooks or media keeps exact { groups: [], notes: [] } shape.
        const plainCharRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: 'Plain.png' })
            .expect(200);
        expect(plainCharRes.body).toEqual({ groups: [], notes: [] });

        // Character with bound lorebooks preserves groups/notes and adds boundLorebooks (no byAvatar).
        const charWithLoreRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: 'Alice.png' })
            .expect(200);
        expect(charWithLoreRes.body).toEqual({
            groups: [{ kind: 'image', items: [{ path: '/user/images/Alice/pic.png', size: 8 }] }],
            notes: [],
            boundLorebooks: {
                chatBound: [{ name: 'Solo Book', chats: ['main'], avatar: 'Alice.png' }],
                characterImported: [{ name: 'Imported Solo', avatar: 'Alice.png' }],
            },
        });

        // Solo chat with bound lorebook.
        const chatWithLoreRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'chat', char_dir: 'Alice', chat_name: 'main' })
            .expect(200);
        expect(chatWithLoreRes.body).toEqual({
            groups: [{ kind: 'image', items: [{ path: '/user/images/Alice/pic.png', size: 8 }] }],
            notes: [],
            boundLorebooks: {
                chatBound: [{ name: 'Solo Book', chats: ['main'], avatar: 'Alice.png' }],
                characterImported: [],
            },
        });

        // Group chat with bound lorebook.
        const groupChatRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'chat', is_group: true, chat_name: 'group-nightly' })
            .expect(200);
        expect(groupChatRes.body).toEqual({
            groups: [],
            notes: [],
            boundLorebooks: {
                chatBound: [{ name: 'Group Book', chats: ['group-nightly'], avatar: '' }],
                characterImported: [],
            },
        });

        // Chat referencing only a non-existent lorebook omits boundLorebooks.
        const plainChatRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'chat', char_dir: 'Plain', chat_name: 'plain-chat' })
            .expect(200);
        expect(plainChatRes.body).toEqual({ groups: [], notes: [] });

        // Path traversal / empty input rejections on single scopes.
        await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: '../Plain.png' })
            .expect(400);
        await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: '' })
            .expect(400);
        await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'chat', char_dir: 'Plain', chat_name: '..' })
            .expect(400);
    });

    test('fetchMediaDeletionCandidates works end-to-end against server for batch and legacy payloads', async () => {
        await seedWorld(harness.handle, 'Realm One');
        writeCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'Realm One',
            characterBook: { name: 'Realm One', entries: [] },
        });
        writeImage(harness.dirs.root, '/user/images/Alice/pic.png', 10);

        const address = harness.server.address();
        const baseUrl = `http://127.0.0.1:${address.port}`;
        const realFetch = globalThis.fetch;
        globalThis.fetch = (input, init) => {
            const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
            return realFetch(url, init);
        };

        try {
            const batchResult = await fetchMediaDeletionCandidates({
                scope: 'characters',
                avatars: ['Alice.png'],
                includeChats: true,
            });
            expect(batchResult).toEqual({
                groups: [{ kind: 'image', items: [{ path: '/user/images/Alice/pic.png', size: 10 }] }],
                notes: [],
                byAvatar: { 'Alice.png': ['/user/images/Alice/pic.png'] },
                boundLorebooks: {
                    chatBound: [],
                    characterImported: [{ name: 'Realm One', avatar: 'Alice.png' }],
                },
            });

            const emptyResult = await fetchMediaDeletionCandidates({
                scope: 'characters',
                avatars: [],
            });
            expect(emptyResult).toEqual({
                groups: [],
                notes: [],
                byAvatar: {},
                boundLorebooks: { chatBound: [], characterImported: [] },
            });

            await expect(fetchMediaDeletionCandidates({
                scope: 'characters',
                avatars: 'Alice.png',
            })).rejects.toThrow('deletion-candidates failed with status 400');

            await expect(fetchMediaDeletionCandidates({
                scope: 'characters',
            })).rejects.toThrow('deletion-candidates failed with status 400');
        } finally {
            globalThis.fetch = realFetch;
        }
    });

    test('scope=characters preserves per-avatar chatBound attribution when multiple characters bind the same lorebook', async () => {
        await seedWorld(harness.handle, 'Shared Realm');

        writeCard(harness.dirs.characters, 'Alice.png', { name: 'Alice' });
        writeCard(harness.dirs.characters, 'Bob.png', { name: 'Bob' });
        writeCard(harness.dirs.characters, 'Carol.png', {
            name: 'Carol',
            world: 'Shared Realm',
            characterBook: { name: 'Shared Realm', entries: [{ keys: ['k'], content: 'v' }] },
        });

        const chatRepo = getChatRepo();
        await chatRepo.save(
            harness.handle,
            'Alice',
            'shared-chat',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'Shared Realm' } },
            [{ name: 'Alice', mes: 'hi' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Alice',
            'alice-only',
            { user_name: 'tester', character_name: 'Alice', chat_metadata: { world_info: 'Shared Realm' } },
            [{ name: 'Alice', mes: 'hi again' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Bob',
            'shared-chat',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: { world_info: 'Shared Realm' } },
            [{ name: 'Bob', mes: 'hello' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'Bob',
            'bob-only',
            { user_name: 'tester', character_name: 'Bob', chat_metadata: { world_info: 'Shared Realm' } },
            [{ name: 'Bob', mes: 'hello again' }],
            null,
        );

        const response = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'characters', avatars: ['Bob.png', 'Alice.png', 'Carol.png'], includeChats: true })
            .expect(200);

        expect(response.body.boundLorebooks).toEqual({
            chatBound: [
                { name: 'Shared Realm', chats: ['alice-only', 'shared-chat'], avatar: 'Alice.png' },
                { name: 'Shared Realm', chats: ['bob-only', 'shared-chat'], avatar: 'Bob.png' },
            ],
            characterImported: [],
        });
    });
});
