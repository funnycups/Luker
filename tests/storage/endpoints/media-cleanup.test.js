import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as mediaRouter } from '../../../src/endpoints/media-cleanup.js';
import { getChatRepo } from '../../../src/storage/index.js';
import { write as writeCardChunk } from '../../../src/character-card-parser.js';
import { appendMediaAttribution } from '../../../src/endpoints/media-attribution.js';

const SEED_PNG = fileURLToPath(new URL('../../../default/content/default_Seraphina.png', import.meta.url));
const HEADER = { user_name: 'tester', character_name: 'Ash', chat_metadata: {} };

function writeCard(dir, avatarFile, name) {
    fs.mkdirSync(dir, { recursive: true });
    const seed = fs.readFileSync(SEED_PNG);
    const card = { spec: 'chara_card_v2', spec_version: '2.0', name, data: { name, description: '' } };
    fs.writeFileSync(path.join(dir, avatarFile), writeCardChunk(seed, JSON.stringify(card)));
}

function writeFileAt(userRoot, clientPath, bytes = 8) {
    const diskPath = path.join(userRoot, clientPath);
    fs.mkdirSync(path.dirname(diskPath), { recursive: true });
    fs.writeFileSync(diskPath, Buffer.alloc(bytes));
    return diskPath;
}

describe.each(ENDPOINT_HARNESSES)('media deletion candidates on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => { app.use('/api/media', mediaRouter); },
        });
        fs.mkdirSync(harness.dirs.userImages, { recursive: true });
    });

    test('chat scope unions sidecar index and body-scanned references, strips .jsonl, and drops missing/outside paths', async () => {
        await getChatRepo().save(harness.handle, 'Ash', 'main', HEADER, [
            { name: 'Ash', mes: 'see <img src="/user/images/Ash/body.png"> and /user/images/Ash/gone.png and /user/files/x.png' },
        ], null);
        writeFileAt(harness.dirs.root, '/user/images/Ash/body.png');
        writeFileAt(harness.dirs.root, '/user/images/Ash/indexed.png');
        await appendMediaAttribution(
            { profile: { handle: harness.handle }, directories: harness.dirs },
            { char_dir: 'Ash', chat_name: 'main' },
            '/user/images/Ash/indexed.png',
            'Ash',
        );

        for (const chatName of ['main', 'main.jsonl']) {
            const response = await request(harness.server)
                .post('/api/media/deletion-candidates')
                .send({ scope: 'chat', char_dir: 'Ash', chat_name: chatName })
                .expect(200);

            const paths = response.body.groups.flatMap(group => group.items.map(item => item.path));
            expect(new Set(paths)).toEqual(new Set(['/user/images/Ash/body.png', '/user/images/Ash/indexed.png']));
            expect(response.body.notes).toEqual([]);
        }
    });

    test('chat scope skips references that cannot be a file', async () => {
        await getChatRepo().save(harness.handle, 'Ash', 'main', HEADER, [
            { name: 'Ash', mes: `<img src='/user/images/Ash/body.png'>, '/user/images/Ash/body.png'${'，长'.repeat(100)}` },
            { name: 'Ash', mes: `/user/images/Ash/body.png${'长'.repeat(100)}` },
            { name: 'Ash', mes: '/user/images/Ash/body.png/other.png' },
        ], null);
        writeFileAt(harness.dirs.root, '/user/images/Ash/body.png');

        const response = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'chat', char_dir: 'Ash', chat_name: 'main' })
            .expect(200);

        const paths = response.body.groups.flatMap(group => group.items.map(item => item.path));
        expect(paths).toEqual(['/user/images/Ash/body.png']);
    });

    test('chat scope resolves group chat references', async () => {
        const groupId = 'group-nightly';
        await getChatRepo().save(harness.handle, '', groupId, HEADER, [
            { name: 'Ash', mes: 'see <img src="/user/images/group-body.png">' },
        ], null, { isGroup: true, groupId });
        writeFileAt(harness.dirs.root, '/user/images/group-body.png');

        const response = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'chat', is_group: true, chat_name: groupId })
            .expect(200);

        const paths = response.body.groups.flatMap(group => group.items.map(item => item.path));
        expect(paths).toEqual(['/user/images/group-body.png']);
    });

    test('character scope lists owned folders plus chat references and skips folder scan on duplicate card names', async () => {
        writeCard(harness.dirs.characters, 'ash.png', 'Ash');
        const emptyRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: 'ash.png' })
            .expect(200);
        expect(emptyRes.body).toEqual({ groups: [], notes: [] });

        const gallery = writeFileAt(harness.dirs.root, '/user/images/Ash/gallery.png', 16);
        const sprite = writeFileAt(harness.dirs.root, '/characters/Ash/happy.png', 4);
        await getChatRepo().save(harness.handle, 'ash', 'main', HEADER, [
            { name: 'Ash', mes: '<img src="/user/images/Ash/body.png">' },
        ], null);
        const body = writeFileAt(harness.dirs.root, '/user/images/Ash/body.png', 32);

        const response = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: 'ash.png' })
            .expect(200);

        const imagePaths = new Set(response.body.groups.find(g => g.kind === 'image').items.map(i => i.path));
        const spritePaths = response.body.groups.find(g => g.kind === 'sprite').items.map(i => i.path);
        expect(imagePaths).toEqual(new Set(['/user/images/Ash/gallery.png', '/user/images/Ash/body.png']));
        expect(spritePaths).toEqual(['/characters/Ash/happy.png']);
        expect(response.body.groups.find(g => g.kind === 'image').items.find(i => i.path === '/user/images/Ash/gallery.png').size).toBe(16);
        expect(response.body.notes).toEqual([]);
        expect(fs.existsSync(gallery) && fs.existsSync(sprite) && fs.existsSync(body)).toBe(true);

        writeCard(harness.dirs.characters, 'ash-copy.png', 'Ash');
        const sharedRes = await request(harness.server)
            .post('/api/media/deletion-candidates')
            .send({ scope: 'character', avatar: 'ash.png' })
            .expect(200);
        const sharedPaths = sharedRes.body.groups.flatMap(group => group.items.map(item => item.path));
        expect(sharedPaths).toEqual(['/user/images/Ash/body.png']);
        expect(sharedRes.body.notes).toEqual(['same_name_shared_folder_skipped']);
    });

    test('rejects unsupported scopes and missing chat names', async () => {
        await request(harness.server).post('/api/media/deletion-candidates').send({ scope: 'server' }).expect(400);
        await request(harness.server).post('/api/media/deletion-candidates').send({ scope: 'chat', char_dir: 'Ash' }).expect(400);
    });
});

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('media delete (FS disk-only route)', () => {
        let harness;

        beforeEach(async () => {
            harness = await makeEndpointHarness({
                mode: 'fs',
                mount: (app) => { app.use('/api/media', mediaRouter); },
            });
        });

        test('deletes only files under user images and characters, skipping foreign paths and already-removed entries', async () => {
            const gallery = writeFileAt(harness.dirs.root, '/user/images/Ash/pic.png', 4);
            const sprite = writeFileAt(harness.dirs.root, '/characters/Ash/happy.png', 4);
            const foreign = writeFileAt(harness.dirs.root, '/backups/keep.png', 4);

            const response = await request(harness.server)
                .post('/api/media/delete')
                .send({
                    paths: [
                        '/user/images/Ash/pic.png',
                        '/characters/Ash/happy.png',
                        '/backups/keep.png',
                        '/user/images/Ash/../Ash/pic.png',
                        '/user/images/Ash/race.png',
                    ],
                })
                .expect(200);

            expect(new Set(response.body.deleted)).toEqual(new Set(['/user/images/Ash/pic.png', '/characters/Ash/happy.png']));
            expect(new Set(response.body.skipped)).toEqual(new Set(['/backups/keep.png', '/user/images/Ash/race.png']));
            expect(response.body.failed).toEqual([]);
            expect(fs.existsSync(gallery)).toBe(false);
            expect(fs.existsSync(sprite)).toBe(false);
            expect(fs.existsSync(foreign)).toBe(true);
        });

        test('skips traversal outside the root and non-strings, and rejects missing paths array', async () => {
            const response = await request(harness.server)
                .post('/api/media/delete')
                .send({ paths: ['/user/images/../../config.yaml', 42, '/user/images/Ash/../../user/images/Ash/gone.png'] })
                .expect(200);
            expect(response.body.deleted).toEqual([]);
            expect(response.body.failed).toEqual([]);
            expect(response.body.skipped.length).toBe(3);

            await request(harness.server).post('/api/media/delete').send({}).expect(400);
        });
    });
}
