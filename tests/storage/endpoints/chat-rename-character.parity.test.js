// Endpoint parity coverage for POST /api/chats/rename-character.
//
// Updating a character's name across past chats runs server-side against
// ChatRepo so neither rename nor replace-with-rename downloads, diffs, and
// patches every chat sequentially in the browser.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from '../harness/endpoint-harness.js';
import { router as chatsRouter } from '../../../src/endpoints/chats.js';
import { router as charactersRouter } from '../../../src/endpoints/characters.js';
import { getChatRepo } from '../../../src/storage/index.js';
import { read as readPngCard, write as writePngCard } from '../../../src/character-card-parser.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SEED_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/default_Seraphina.png'));

function writeCharacterPng(charactersDir, avatarFile, name, chat = '') {
    const data = {
        name,
        description: 'Cartographer of the eastern headland.',
        first_mes: '*Ash adjusts the lantern.*',
        extensions: {},
    };
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        chat,
        data,
    };
    fs.writeFileSync(path.join(charactersDir, avatarFile), writePngCard(SEED_PNG, JSON.stringify(payload)));
}

const SAMPLE_HEADER = {
    user_name: 'tester',
    character_name: 'Ash v2',
    create_date: '2026-06-22 12:00:00',
    chat_metadata: { lorebook: 'TestLore' },
};

describe.each(ENDPOINT_HARNESSES)('POST /api/chats/rename-character on $name', ({ mode }) => {
    let harness;

    beforeEach(async () => {
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use('/api/chats', chatsRouter);
                app.use('/api/characters', charactersRouter);
            },
        });
    });

    test('rewrites character messages, renames auto-generated chat files, keeps custom chats, and updates active chat pointer on the card', async () => {
        const repo = getChatRepo();
        const activeOldBase = 'Ash v1 - 2026-06-22@12h00m00s';
        const activeNewBase = 'Ash v2 - 2026-06-22@12h00m00s';
        const secondOldBase = 'Ash v1 - 2026-06-23@09h30m00s';
        const secondNewBase = 'Ash v2 - 2026-06-23@09h30m00s';
        const customBase = 'Harbour Expedition';

        writeCharacterPng(harness.dirs.characters, 'Ash v2.png', 'Ash v2', activeOldBase);

        await repo.save(harness.handle, 'Ash v2', activeOldBase, SAMPLE_HEADER, [
            { name: 'Ash v1', is_user: false, is_system: false, mes: 'The lantern is steady.' },
            { name: 'tester', is_user: true, is_system: false, mes: 'Checking the reef.' },
            { name: 'System', is_user: false, is_system: true, mes: 'Weather shifted.' },
            { name: 'Narrator', is_user: false, is_system: false, extra: { type: 'narrator' }, mes: 'Rain begins.' },
        ], null);

        await repo.save(harness.handle, 'Ash v2', secondOldBase, SAMPLE_HEADER, [
            { name: 'Ash v1', is_user: false, is_system: false, mes: 'Second voyage log.' },
        ], null);

        await repo.save(harness.handle, 'Ash v2', customBase, SAMPLE_HEADER, [
            { name: 'Ash v1', is_user: false, is_system: false, mes: 'Custom session log.' },
        ], null);

        const res = await request(harness.server)
            .post('/api/chats/rename-character')
            .send({
                avatar_url: 'Ash v2.png',
                new_name: 'Ash v2',
                previous_display_name: 'Ash v1',
                rename_chat_files: true,
                active_chat: activeOldBase,
            })
            .expect(200);

        expect(res.body.ok).toBe(true);
        expect(res.body.updatedCount).toBe(3);
        expect(res.body.failedFiles).toEqual([]);
        expect(res.body.renamedActiveChat).toBe(activeNewBase);
        expect(res.body.renamedFiles).toEqual(expect.arrayContaining([
            {
                oldBase: activeOldBase,
                newBase: activeNewBase,
                oldFileName: `${activeOldBase}.jsonl`,
                newFileName: `${activeNewBase}.jsonl`,
            },
            {
                oldBase: secondOldBase,
                newBase: secondNewBase,
                oldFileName: `${secondOldBase}.jsonl`,
                newFileName: `${secondNewBase}.jsonl`,
            },
        ]));
        expect(res.body.renamedFiles).toHaveLength(2);

        expect(await repo.get(harness.handle, 'Ash v2', activeOldBase)).toBeNull();
        expect(await repo.get(harness.handle, 'Ash v2', secondOldBase)).toBeNull();

        const renamedActive = await repo.get(harness.handle, 'Ash v2', activeNewBase);
        expect(renamedActive).not.toBeNull();
        expect(renamedActive.body.map(m => m.name)).toEqual(['Ash v2', 'tester', 'System', 'Narrator']);

        const renamedSecond = await repo.get(harness.handle, 'Ash v2', secondNewBase);
        expect(renamedSecond.body[0].name).toBe('Ash v2');

        const customChat = await repo.get(harness.handle, 'Ash v2', customBase);
        expect(customChat).not.toBeNull();
        expect(customChat.body[0].name).toBe('Ash v2');

        const cardAfter = JSON.parse(readPngCard(fs.readFileSync(path.join(harness.dirs.characters, 'Ash v2.png'))));
        expect(cardAfter.chat).toBe(activeNewBase);
    });

    test('skips rewriting chats that already carry the target name and isolates rename collisions', async () => {
        const repo = getChatRepo();
        const collidingOld = 'Ash v1 - 2026-06-22@10h00m00s';
        const collidingNew = 'Ash v2 - 2026-06-22@10h00m00s';
        const cleanOld = 'Ash v1 - 2026-06-22@11h00m00s';
        const cleanNew = 'Ash v2 - 2026-06-22@11h00m00s';

        writeCharacterPng(harness.dirs.characters, 'Ash v2.png', 'Ash v2', '');

        await repo.save(harness.handle, 'Ash v2', collidingNew, SAMPLE_HEADER, [
            { name: 'Ash v2', is_user: false, is_system: false, mes: 'Already exists.' },
        ], null);
        const untouchedBefore = await repo.get(harness.handle, 'Ash v2', collidingNew);

        await repo.save(harness.handle, 'Ash v2', collidingOld, SAMPLE_HEADER, [
            { name: 'Ash v1', is_user: false, is_system: false, mes: 'Colliding chat.' },
        ], null);

        await repo.save(harness.handle, 'Ash v2', cleanOld, SAMPLE_HEADER, [
            { name: 'Ash v1', is_user: false, is_system: false, mes: 'Clean chat.' },
        ], null);

        const res = await request(harness.server)
            .post('/api/chats/rename-character')
            .send({
                avatar_url: 'Ash v2.png',
                new_name: 'Ash v2',
                previous_display_name: 'Ash v1',
                rename_chat_files: true,
            })
            .expect(200);

        expect(res.body.updatedCount).toBe(2);
        expect(res.body.renamedFiles).toEqual([
            {
                oldBase: cleanOld,
                newBase: cleanNew,
                oldFileName: `${cleanOld}.jsonl`,
                newFileName: `${cleanNew}.jsonl`,
            },
        ]);
        expect(res.body.failedFiles).toEqual([
            expect.objectContaining({ file_name: `${collidingOld}.jsonl` }),
        ]);

        const untouchedAfter = await repo.get(harness.handle, 'Ash v2', collidingNew);
        expect(untouchedAfter.integrity).toBe(untouchedBefore.integrity);

        const cleanAfter = await repo.get(harness.handle, 'Ash v2', cleanNew);
        expect(cleanAfter.body[0].name).toBe('Ash v2');
    });

    test('rejects missing avatar_url or new_name with 400', async () => {
        const missingName = await request(harness.server)
            .post('/api/chats/rename-character')
            .send({ avatar_url: 'Ash v2.png' })
            .expect(400);
        expect(missingName.body.error).toBe('invalid_request');

        const missingAvatar = await request(harness.server)
            .post('/api/chats/rename-character')
            .send({ new_name: 'Ash v2' })
            .expect(400);
        expect(missingAvatar.body.error).toBe('invalid_request');
    });
});
