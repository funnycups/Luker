import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as charactersRouter } from '../src/endpoints/characters.js';
import {
    getCharacter,
    getCharactersSnapshot,
    renameCharacterAtomic,
    setCharacterState,
} from '../src/characters/service.js';
import {
    diskCache,
    invalidateAllCharacterCaches,
    invalidateCharacterCardMemoryCache,
} from '../src/characters/cache.js';
import { read as readCardChunk, write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { setSkillMemoryIndexInvalidator } from '../src/skills/index-invalidation.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, getWorldInfoRepo, setReadOnly } from '../src/storage/index.js';
import { applyJsonPatch } from '../src/storage/repositories/json-patch.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function seedCard(charsDir, avatarFile, { name, chat = '', world = '', fav = false, extraExtensions = {} } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const data = {
        name,
        description: `Card for ${name}`,
        extensions: {
            ...(world ? { world } : {}),
            fav,
            ...extraExtensions,
        },
    };
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        ...(chat ? { chat } : {}),
        description: data.description,
        data,
    };
    const filePath = path.join(charsDir, avatarFile);
    fs.writeFileSync(filePath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return filePath;
}

function writeFile(targetPath, content = 'data') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    return targetPath;
}

afterAll(() => {
    diskCache.dispose();
});

describe.each(ENDPOINT_HARNESSES)('atomic character rename & batch mutations on $name', ({ mode }) => {
    let harness;
    let idempotency;
    let invalidatedHandles;
    let restoreInvalidator;

    function ownerObj() {
        return {
            handle: harness.handle,
            directories: harness.dirs,
        };
    }

    beforeEach(async () => {
        invalidatedHandles = [];
        const previousInvalidator = setSkillMemoryIndexInvalidator((handle) => {
            invalidatedHandles.push(handle);
        });
        restoreInvalidator = () => setSkillMemoryIndexInvalidator(previousInvalidator);

        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/characters', charactersRouter);
                app.use(storageErrorHandler);
            },
        });
    });

    afterEach(() => {
        setReadOnly(false);
        idempotency?.dispose();
        restoreInvalidator?.();
        jest.restoreAllMocks();
    });

    test('POST /api/characters/rename-atomic atomically renames PNG, chats, card-apps, sidecars, skills, groups, group chats, unshared sprites, and settings while preserving user/images', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        await worldRepo.save(harness.handle, 'RealmBook', {
            entries: { 0: { uid: 0, key: ['realm'], content: 'Realm lore' } },
        });

        const oldPng = seedCard(harness.dirs.characters, 'Alice.png', {
            name: 'Alice',
            world: 'RealmBook',
            fav: true,
        });
        seedCard(harness.dirs.characters, 'Bob.png', { name: 'Bob' });

        await setCharacterState(owner, { avatarUrl: 'Alice.png', namespace: 'panel', data: { pinned: true } });
        const cardAppFile = writeFile(path.join(harness.dirs.cardApps, 'Alice', 'app.json'), '{"id":"alice-app"}');
        const skillFile = writeFile(
            path.join(harness.dirs.root, 'skills', 'character', 'Alice.png', 'tactics', 'SKILL.md'),
            '---\nname: tactics\ndescription: test\n---\n',
        );
        const spriteFile = writeFile(path.join(harness.dirs.characters, 'Alice', 'happy.png'), 'sprite-bytes');
        const galleryFile = writeFile(path.join(harness.dirs.userImages, 'Alice', 'portrait.png'), 'gallery-bytes');
        const oldThumb = writeFile(path.join(harness.dirs.thumbnailsAvatar, 'Alice.png'), 'thumb-bytes');
        // Extra file under chats/<old> ensures directory move uses async rename in both fs and sqlite modes.
        writeFile(path.join(harness.dirs.chats, 'Alice', 'notes.txt'), 'chat-note');

        await chatRepo.save(
            harness.handle,
            'Alice',
            'Alice - 2026-01-01',
            { user_name: 'Tester', character_name: 'Alice', chat_metadata: {} },
            [
                { name: 'Tester', is_user: true, mes: 'Hi Alice' },
                { name: 'Alice', is_user: false, mes: 'Hello!' },
            ],
            null,
        );

        await groupRepo.save(harness.handle, 'g-active', {
            id: 'g-active',
            name: 'Party',
            members: ['Alice.png', 'Bob.png'],
            disabled_members: [],
            chats: ['g-active-chat'],
            chat_id: 'g-active-chat',
        });
        await groupRepo.save(harness.handle, 'g-disabled', {
            id: 'g-disabled',
            name: 'Bench',
            members: ['Bob.png'],
            disabled_members: ['Alice.png'],
            chats: ['g-disabled-chat'],
            chat_id: 'g-disabled-chat',
        });
        await groupRepo.save(harness.handle, 'g-unrelated', {
            id: 'g-unrelated',
            name: 'Solo Bob',
            members: ['Bob.png'],
            disabled_members: [],
            chats: ['g-unrelated-chat'],
            chat_id: 'g-unrelated-chat',
        });

        await chatRepo.save(
            harness.handle,
            '',
            'g-active-chat',
            { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            [
                { name: 'Tester', is_user: true, mes: 'Group hi' },
                {
                    name: 'Alice',
                    is_user: false,
                    is_system: false,
                    force_avatar: '/thumbnail?type=avatar&file=Alice.png',
                    original_avatar: 'Alice.png',
                    mes: 'Alice speaks',
                },
                {
                    name: 'Bob',
                    is_user: false,
                    is_system: false,
                    force_avatar: '/thumbnail?type=avatar&file=Bob.png',
                    original_avatar: 'Bob.png',
                    mes: 'Bob speaks',
                },
                {
                    name: 'System',
                    is_user: false,
                    is_system: true,
                    force_avatar: '/thumbnail?type=avatar&file=Alice.png',
                    mes: 'System event',
                },
            ],
            null,
            { isGroup: true, groupId: 'g-active-chat' },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'g-disabled-chat',
            { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            [
                {
                    name: 'Alice',
                    is_user: false,
                    is_system: false,
                    force_avatar: '/thumbnail?type=avatar&file=Alice.png',
                    original_avatar: 'Alice.png',
                    mes: 'Earlier disabled Alice',
                },
            ],
            null,
            { isGroup: true, groupId: 'g-disabled-chat' },
        );

        const initialSettings = {
            active_character: 'Alice.png',
            tag_map: {
                'Alice.png': ['tag-1', 'tag-2'],
                'Bob.png': ['tag-3'],
            },
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Alice', extraBooks: ['RealmBook'] },
                        { name: 'Bob', extraBooks: ['OtherBook'] },
                    ],
                },
            },
            extension_settings: {
                note: {
                    chara: [
                        { name: 'Alice', prompt: 'Alice note' },
                        { name: 'Bob', prompt: 'Bob note' },
                    ],
                },
                gallery: {
                    folders: {},
                },
            },
        };
        await settingsRepo.save(harness.handle, initialSettings);

        const cpSpy = jest.spyOn(fs, 'cpSync');
        const rmSyncSpy = jest.spyOn(fs, 'rmSync');
        const renameSpy = jest.spyOn(fs.promises, 'rename');

        const res = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .set('X-Idempotency-Key', 'rename-alice-1')
            .send({
                avatarUrl: 'Alice.png',
                newName: 'Alicia',
                renameChats: true,
                renameSprites: true,
            })
            .expect(200);

        expect(cpSpy).not.toHaveBeenCalled();
        expect(rmSyncSpy).not.toHaveBeenCalled();
        expect(renameSpy).toHaveBeenCalled();

        expect(res.body.ok).toBe(true);
        expect(res.body.oldAvatar).toBe('Alice.png');
        expect(res.body.newAvatar).toBe('Alicia.png');
        expect(res.body.renamedSpriteFolder).toBe('Alicia');

        // Returned character matches full runtime character format.
        expect(res.body.character).toMatchObject({
            avatar: 'Alicia.png',
            name: 'Alicia',
            fav: true,
            data: {
                name: 'Alicia',
                extensions: {
                    world: 'RealmBook',
                    fav: true,
                },
            },
        });
        expect(typeof res.body.character.date_added).toBe('number');
        expect(typeof res.body.character.date_last_chat).toBe('number');
        expect(typeof res.body.character.chat_size).toBe('number');

        // PNG card moved and old PNG/thumb removed.
        expect(fs.existsSync(oldPng)).toBe(false);
        expect(fs.existsSync(oldThumb)).toBe(false);
        const newPng = path.join(harness.dirs.characters, 'Alicia.png');
        expect(fs.existsSync(newPng)).toBe(true);
        expect(JSON.parse(readCardChunk(fs.readFileSync(newPng))).data.name).toBe('Alicia');

        // card-apps, sidecars, skills, and chat-dir notes moved cleanly.
        expect(fs.existsSync(cardAppFile)).toBe(false);
        expect(fs.readFileSync(path.join(harness.dirs.cardApps, 'Alicia', 'app.json'), 'utf8')).toBe('{"id":"alice-app"}');
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Alice.state.panel.json'))).toBe(false);
        expect(JSON.parse(fs.readFileSync(path.join(harness.dirs.characters, 'Alicia.state.panel.json'), 'utf8'))).toEqual({ pinned: true });
        expect(fs.existsSync(skillFile)).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'character', 'Alicia.png', 'tactics', 'SKILL.md'))).toBe(true);
        expect(invalidatedHandles).toContain(harness.handle);
        expect(fs.existsSync(path.join(harness.dirs.chats, 'Alice'))).toBe(false);
        expect(fs.readFileSync(path.join(harness.dirs.chats, 'Alicia', 'notes.txt'), 'utf8')).toBe('chat-note');

        // Sprites moved to Alicia, while user/images/Alice stays untouched on disk.
        expect(fs.existsSync(spriteFile)).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Alicia', 'happy.png'))).toBe(true);
        expect(fs.existsSync(galleryFile)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.userImages, 'Alicia'))).toBe(false);

        // Solo chat moved in ChatRepo and messages updated.
        expect(await chatRepo.listForCharacter(harness.handle, 'Alice')).toEqual([]);
        const migratedSolo = await chatRepo.get(harness.handle, 'Alicia', 'Alice - 2026-01-01');
        expect(migratedSolo?.body).toEqual([
            { name: 'Tester', is_user: true, mes: 'Hi Alice' },
            { name: 'Alicia', is_user: false, mes: 'Hello!' },
        ]);

        // Groups and group chat messages updated.
        expect(res.body.updatedGroups).toHaveLength(2);
        expect(res.body.updatedGroups).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'g-active', members: ['Alicia.png', 'Bob.png'], disabled_members: [] }),
            expect.objectContaining({ id: 'g-disabled', members: ['Bob.png'], disabled_members: ['Alicia.png'] }),
        ]));

        const liveGroupActive = await groupRepo.get(harness.handle, 'g-active');
        const liveGroupDisabled = await groupRepo.get(harness.handle, 'g-disabled');
        const liveGroupUnrelated = await groupRepo.get(harness.handle, 'g-unrelated');
        expect(liveGroupActive.members).toEqual(['Alicia.png', 'Bob.png']);
        expect(liveGroupDisabled.disabled_members).toEqual(['Alicia.png']);
        expect(liveGroupUnrelated.members).toEqual(['Bob.png']);

        const activeGroupChat = await chatRepo.get(harness.handle, '', 'g-active-chat', { isGroup: true, groupId: 'g-active-chat' });
        expect(activeGroupChat?.body).toEqual([
            { name: 'Tester', is_user: true, mes: 'Group hi' },
            {
                name: 'Alicia',
                is_user: false,
                is_system: false,
                force_avatar: '/thumbnail?type=avatar&file=Alicia.png',
                original_avatar: 'Alicia.png',
                mes: 'Alice speaks',
            },
            {
                name: 'Bob',
                is_user: false,
                is_system: false,
                force_avatar: '/thumbnail?type=avatar&file=Bob.png',
                original_avatar: 'Bob.png',
                mes: 'Bob speaks',
            },
            {
                name: 'System',
                is_user: false,
                is_system: true,
                force_avatar: '/thumbnail?type=avatar&file=Alice.png',
                mes: 'System event',
            },
        ]);
        const disabledGroupChat = await chatRepo.get(harness.handle, '', 'g-disabled-chat', { isGroup: true, groupId: 'g-disabled-chat' });
        expect(disabledGroupChat?.body?.[0]).toMatchObject({
            name: 'Alicia',
            force_avatar: '/thumbnail?type=avatar&file=Alicia.png',
            original_avatar: 'Alicia.png',
        });

        // SettingsRepo updated + settingsDelta matches live settings identically.
        const liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings).toEqual({
            active_character: 'Alicia.png',
            tag_map: {
                'Alicia.png': ['tag-1', 'tag-2'],
                'Bob.png': ['tag-3'],
            },
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Alicia', extraBooks: ['RealmBook'] },
                        { name: 'Bob', extraBooks: ['OtherBook'] },
                    ],
                },
            },
            extension_settings: {
                note: {
                    chara: [
                        { name: 'Alicia', prompt: 'Alice note' },
                        { name: 'Bob', prompt: 'Bob note' },
                    ],
                },
                gallery: {
                    folders: {
                        'Alicia.png': 'Alice',
                    },
                },
            },
        });
        expect(applyJsonPatch(initialSettings, res.body.settingsDelta.operations)).toEqual(liveSettings);

        // Idempotency replay returns exact cached response without mutating again.
        const replayRes = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .set('X-Idempotency-Key', 'rename-alice-1')
            .send({
                avatarUrl: 'Alice.png',
                newName: 'Alicia',
                renameChats: true,
                renameSprites: true,
            })
            .expect(200);
        expect(replayRes.body).toEqual(res.body);
    });

    test('rename-atomic preserves shared sprites folder, migrates custom gallery folder binding, and respects renameChats: false / renameSprites: false', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const settingsRepo = getSettingsRepo();

        // Shared sprite folder test: Alice Smith.png and Alice Twin.png share folder "Alice"
        seedCard(harness.dirs.characters, 'Alice Smith.png', { name: 'Alice' });
        seedCard(harness.dirs.characters, 'Alice Twin.png', { name: 'Alice' });
        const sharedSprite = writeFile(path.join(harness.dirs.characters, 'Alice', 'smile.png'), 'shared-sprite');
        writeFile(path.join(harness.dirs.userImages, 'CustomAliceDir', 'cg.png'), 'cg');

        await chatRepo.save(
            harness.handle,
            'Alice Smith',
            'chat-1',
            { user_name: 'Tester', character_name: 'Alice', chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'Keep old speaker name' }],
            null,
        );
        await groupRepo.save(harness.handle, 'g-enc', {
            id: 'g-enc',
            name: 'Encoded Group',
            members: ['Alice Smith.png'],
            disabled_members: [],
            chats: ['g-enc-chat'],
            chat_id: 'g-enc-chat',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'g-enc-chat',
            { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            [{
                name: 'Alice',
                is_user: false,
                is_system: false,
                force_avatar: `/thumbnail?type=avatar&file=${encodeURIComponent('Alice Smith.png')}`,
                original_avatar: 'Alice Smith.png',
                mes: 'Encoded avatar line',
            }],
            null,
            { isGroup: true, groupId: 'g-enc-chat' },
        );

        const initialSettings = {
            extension_settings: {
                gallery: {
                    folders: {
                        'Alice Smith.png': 'CustomAliceDir',
                    },
                },
            },
        };
        await settingsRepo.save(harness.handle, initialSettings);

        const sharedRes = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .send({
                avatarUrl: 'Alice Smith.png',
                newName: 'Alicia',
                renameChats: false,
                renameSprites: true,
            })
            .expect(200);

        expect(sharedRes.body.newAvatar).toBe('Alicia.png');
        expect(sharedRes.body.renamedSpriteFolder).toBeNull();
        expect(fs.existsSync(sharedSprite)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Alicia'))).toBe(false);

        // Solo chat directory moved, while message name stayed untouched because renameChats: false.
        const soloAfter = await chatRepo.get(harness.handle, 'Alicia', 'chat-1');
        expect(soloAfter?.body?.[0]?.name).toBe('Alice');

        // Encoded force_avatar was updated in group chat.
        const groupChatAfter = await chatRepo.get(harness.handle, '', 'g-enc-chat', { isGroup: true, groupId: 'g-enc-chat' });
        expect(groupChatAfter?.body?.[0]).toMatchObject({
            name: 'Alicia',
            force_avatar: '/thumbnail?type=avatar&file=Alicia.png',
            original_avatar: 'Alicia.png',
        });

        // Custom gallery binding migrated cleanly.
        const liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.extension_settings.gallery.folders).toEqual({
            'Alicia.png': 'CustomAliceDir',
        });
        expect(applyJsonPatch(initialSettings, sharedRes.body.settingsDelta.operations)).toEqual(liveSettings);

        // renameSprites: false skips sprite move even when unshared.
        seedCard(harness.dirs.characters, 'Unshared.png', { name: 'Unshared' });
        const unsharedSprite = writeFile(path.join(harness.dirs.characters, 'Unshared', 'idle.png'), 'idle');
        const noSpritesRes = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .send({
                avatarUrl: 'Unshared.png',
                newName: 'UnsharedRenamed',
                renameSprites: false,
            })
            .expect(200);
        expect(noSpritesRes.body.renamedSpriteFolder).toBeNull();
        expect(fs.existsSync(unsharedSprite)).toBe(true);
    });

    test('rename-atomic enforces read-only guard and rolls back all side effects if a later Repo step fails', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const settingsRepo = getSettingsRepo();

        const origPng = seedCard(harness.dirs.characters, 'Hero.png', { name: 'Hero' });
        const origBytes = fs.readFileSync(origPng);
        await setCharacterState(owner, { avatarUrl: 'Hero.png', namespace: 'panel', data: { step: 1 } });
        writeFile(path.join(harness.dirs.cardApps, 'Hero', 'index.js'), 'v1');
        writeFile(path.join(harness.dirs.root, 'skills', 'character', 'Hero.png', 'dash', 'SKILL.md'), '---\nname: dash\ndescription: x\n---\n');
        writeFile(path.join(harness.dirs.characters, 'Hero', 'joy.png'), 'joy');
        await chatRepo.save(
            harness.handle,
            'Hero',
            'main',
            { user_name: 'Tester', character_name: 'Hero', chat_metadata: {} },
            [{ name: 'Hero', is_user: false, mes: 'Orig' }],
            null,
        );
        await groupRepo.save(harness.handle, 'g1', {
            id: 'g1',
            name: 'Team',
            members: ['Hero.png'],
            disabled_members: [],
            chats: ['g1-chat'],
            chat_id: 'g1-chat',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'g1-chat',
            { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            [{ name: 'Hero', is_user: false, is_system: false, force_avatar: '/thumbnail?type=avatar&file=Hero.png', original_avatar: 'Hero.png', mes: 'Orig group' }],
            null,
            { isGroup: true, groupId: 'g1-chat' },
        );
        await settingsRepo.save(harness.handle, { active_character: 'Hero.png', tag_map: { 'Hero.png': ['t1'] } });

        // Read-only mode blocks before any mutation.
        setReadOnly(true);
        const roRes = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .send({ avatarUrl: 'Hero.png', newName: 'Legend' })
            .expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
        expect(fs.existsSync(origPng)).toBe(true);
        setReadOnly(false);

        // Simulate failure during SettingsRepo.patch -> everything must roll back cleanly.
        jest.spyOn(settingsRepo, 'patch').mockRejectedValueOnce(new Error('injected settings failure'));
        await expect(renameCharacterAtomic(owner, {
            avatarUrl: 'Hero.png',
            newName: 'Legend',
            renameChats: true,
            renameSprites: true,
        })).rejects.toThrow('injected settings failure');

        expect(fs.existsSync(origPng)).toBe(true);
        expect(fs.readFileSync(origPng).equals(origBytes)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Legend.png'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Hero.state.panel.json'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Legend.state.panel.json'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.cardApps, 'Hero', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.cardApps, 'Legend'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'character', 'Hero.png', 'dash', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'character', 'Legend.png'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Hero', 'joy.png'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'Legend'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.chats, 'Legend'))).toBe(false);
        expect((await chatRepo.get(harness.handle, 'Hero', 'main'))?.body?.[0]?.name).toBe('Hero');
        expect(await chatRepo.listForCharacter(harness.handle, 'Legend')).toEqual([]);
        expect((await groupRepo.get(harness.handle, 'g1')).members).toEqual(['Hero.png']);
        expect((await chatRepo.get(harness.handle, '', 'g1-chat', { isGroup: true, groupId: 'g1-chat' }))?.body?.[0]?.name).toBe('Hero');

        // Retrying the exact same rename after rollback must claim Legend.png (not Legend1.png).
        const retried = await renameCharacterAtomic(owner, {
            avatarUrl: 'Hero.png',
            newName: 'Legend',
            renameChats: true,
            renameSprites: true,
        });
        expect(retried.newAvatar).toBe('Legend.png');
    });

    test('rename-atomic returns failedChatFiles when renameChats is true and renameChatFiles is false', async () => {
        const chatRepo = getChatRepo();
        seedCard(harness.dirs.characters, 'FailChat.png', { name: 'FailChat' });

        await chatRepo.save(
            harness.handle,
            'FailChat',
            'healthy',
            { user_name: 'Tester', character_name: 'FailChat', chat_metadata: {} },
            [{ name: 'FailChat', is_user: false, mes: 'Still works' }],
            null,
        );
        await chatRepo.save(
            harness.handle,
            'FailChat',
            'broken',
            { user_name: 'Tester', character_name: 'FailChat', chat_metadata: {} },
            [{ name: 'FailChat', is_user: false, mes: 'Corrupt target' }],
            null,
        );

        const origSave = chatRepo.save.bind(chatRepo);
        jest.spyOn(chatRepo, 'save').mockImplementation(async (h, charDir, chatName, header, body, integrity, opts) => {
            if (charDir === 'FailChatRenamed' && chatName === 'broken') {
                throw new Error('corrupt chat write');
            }
            return origSave(h, charDir, chatName, header, body, integrity, opts);
        });

        const res = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .send({
                avatarUrl: 'FailChat.png',
                newName: 'FailChatRenamed',
                renameChats: true,
                renameChatFiles: false,
            })
            .expect(200);

        expect(res.body.newAvatar).toBe('FailChatRenamed.png');
        expect(res.body.failedChatFiles).toEqual([
            expect.objectContaining({ file_name: 'broken.jsonl', error: expect.stringContaining('corrupt chat write') }),
        ]);
        const healthyAfter = await chatRepo.get(harness.handle, 'FailChatRenamed', 'healthy');
        expect(healthyAfter?.body?.[0]?.name).toBe('FailChatRenamed');

        // Same-stem rename on fs with corrupt JSON on disk must also record failedChatFiles cleanly.
        if (mode === 'fs') {
            jest.restoreAllMocks();
            writeFile(path.join(harness.dirs.chats, 'FailChatRenamed', 'broken.jsonl'), '{corrupt-json');
            const sameStemRes = await request(harness.server)
                .post('/api/characters/rename-atomic')
                .send({
                    avatarUrl: 'FailChatRenamed.png',
                    newName: 'FailChatRenamed',
                    renameChats: true,
                    renameChatFiles: false,
                })
                .expect(200);
            expect(sameStemRes.body.newAvatar).toBe('FailChatRenamed.png');
            expect(sameStemRes.body.failedChatFiles).toEqual([
                expect.objectContaining({ file_name: 'broken.jsonl' }),
            ]);
        }
    });

    test('rename-atomic rolls back already-moved files when moveDirectoryAsync fails mid-loop', async () => {
        if (mode !== 'fs') {
            return;
        }
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        seedCard(harness.dirs.characters, 'MidFail.png', { name: 'MidFail' });

        await chatRepo.save(
            harness.handle,
            'MidFail',
            'main',
            { user_name: 'Tester', character_name: 'MidFail', chat_metadata: {} },
            [{ name: 'MidFail', is_user: false, mes: 'Hello' }],
            null,
        );
        const fileA = writeFile(path.join(harness.dirs.chats, 'MidFail', 'a.txt'), 'alpha');
        const fileB = writeFile(path.join(harness.dirs.chats, 'MidFail', 'b.txt'), 'beta');

        const origRename = fs.promises.rename.bind(fs.promises);
        jest.spyOn(fs.promises, 'rename').mockImplementation(async (src, dst) => {
            if (String(src).endsWith(`${path.sep}b.txt`)) {
                throw new Error('injected mid-move failure');
            }
            return origRename(src, dst);
        });

        await expect(renameCharacterAtomic(owner, {
            avatarUrl: 'MidFail.png',
            newName: 'MidTarget',
            renameChats: true,
            renameSprites: true,
        })).rejects.toThrow('injected mid-move failure');

        expect(fs.existsSync(fileA)).toBe(true);
        expect(fs.readFileSync(fileA, 'utf8')).toBe('alpha');
        expect(fs.existsSync(fileB)).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.chats, 'MidTarget', 'a.txt'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.chats, 'MidTarget', 'b.txt'))).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.chats, 'MidTarget'))).toBe(false);

        jest.restoreAllMocks();
        const retried = await renameCharacterAtomic(owner, {
            avatarUrl: 'MidFail.png',
            newName: 'MidTarget',
            renameChats: true,
            renameSprites: true,
        });
        expect(retried.newAvatar).toBe('MidTarget.png');
    });

    test('legacy POST /api/characters/rename uses async fs.promises.rename, moves character skills, invalidates skill memory index, and keeps status parity', async () => {
        seedCard(harness.dirs.characters, 'Legacy.png', { name: 'Legacy' });
        const legacySkill = writeFile(
            path.join(harness.dirs.root, 'skills', 'character', 'Legacy.png', 'skill-a', 'SKILL.md'),
            '---\nname: skill-a\ndescription: test\n---\n',
        );
        writeFile(path.join(harness.dirs.cardApps, 'Legacy', 'index.js'), 'legacy');
        writeFile(path.join(harness.dirs.chats, 'Legacy', 'extra.txt'), 'extra');

        const cpSpy = jest.spyOn(fs, 'cpSync');
        const rmSyncSpy = jest.spyOn(fs, 'rmSync');

        invalidatedHandles = [];
        const res = await request(harness.server)
            .post('/api/characters/rename')
            .send({ avatar_url: 'Legacy.png', new_name: 'LegacyTwo' })
            .expect(200);

        expect(res.body).toEqual({ avatar: 'LegacyTwo.png' });
        expect(cpSpy).not.toHaveBeenCalled();
        expect(rmSyncSpy).not.toHaveBeenCalled();
        expect(fs.existsSync(legacySkill)).toBe(false);
        expect(fs.existsSync(path.join(harness.dirs.root, 'skills', 'character', 'LegacyTwo.png', 'skill-a', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.cardApps, 'LegacyTwo', 'index.js'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.chats, 'LegacyTwo', 'extra.txt'))).toBe(true);
        expect(invalidatedHandles).toContain(harness.handle);

        await request(harness.server)
            .post('/api/characters/rename')
            .send({ avatar_url: 'Missing.png', new_name: 'Nope' })
            .expect(404);
        await request(harness.server)
            .post('/api/characters/rename')
            .send({ avatar_url: 'LegacyTwo.png' })
            .expect(400);

        // Legacy rename also guards against target sidecar collisions (409), cascades groups & settings, and rolls back on failure.
        writeFile(path.join(harness.dirs.characters, 'LegacyTwo.state.mem.json'), JSON.stringify({ step: 1 }));
        writeFile(path.join(harness.dirs.characters, 'LegacyThree.state.mem.json'), JSON.stringify({ orphan: true }));
        const sidecarConflict = await request(harness.server)
            .post('/api/characters/rename')
            .send({ avatar_url: 'LegacyTwo.png', new_name: 'LegacyThree' })
            .expect(409);
        expect(sidecarConflict.body.code).toBe('rename_target_exists');
        fs.unlinkSync(path.join(harness.dirs.characters, 'LegacyThree.state.mem.json'));

        const groupRepo = getGroupRepo();
        const settingsRepo = getSettingsRepo();
        await groupRepo.save(harness.handle, 'g-legacy-ren', {
            id: 'g-legacy-ren',
            name: 'Legacy Rename Group',
            members: ['LegacyTwo.png'],
            disabled_members: [],
            chats: [],
            chat_id: '',
        });
        await settingsRepo.save(harness.handle, {
            active_character: 'LegacyTwo.png',
            tag_map: { 'LegacyTwo.png': ['hero'] },
            favourites: ['LegacyTwo.png'],
            extension_settings: {
                gallery: { folders: { 'LegacyTwo.png': 'CustomLegacyGallery' } },
            },
            power_user: {
                persona_descriptions: {
                    'user.png': {
                        connections: [{ type: 'character', id: 'LegacyTwo.png' }],
                    },
                },
            },
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'LegacyTwo', extraBooks: ['SomeLore'] }],
                },
            },
        });

        const patchFailSpy = jest.spyOn(settingsRepo, 'patch').mockRejectedValueOnce(new Error('legacy_rename_patch_boom'));
        await request(harness.server)
            .post('/api/characters/rename')
            .send({ avatar_url: 'LegacyTwo.png', new_name: 'LegacyRolledBack' })
            .expect(500);
        patchFailSpy.mockRestore();
        expect(fs.existsSync(path.join(harness.dirs.characters, 'LegacyTwo.png'))).toBe(true);
        expect(fs.existsSync(path.join(harness.dirs.characters, 'LegacyRolledBack.png'))).toBe(false);

        const cascadedRes = await request(harness.server)
            .post('/api/characters/rename')
            .send({ avatar_url: 'LegacyTwo.png', new_name: 'LegacyFinal' })
            .expect(200);
        expect(cascadedRes.body).toEqual({ avatar: 'LegacyFinal.png' });

        const groupAfter = await groupRepo.get(harness.handle, 'g-legacy-ren');
        expect(groupAfter.members).toEqual(['LegacyFinal.png']);
        const settingsAfter = await settingsRepo.get(harness.handle);
        expect(settingsAfter.active_character).toBe('LegacyFinal.png');
        expect(settingsAfter.tag_map).toEqual({ 'LegacyFinal.png': ['hero'] });
        expect(settingsAfter.favourites).toEqual(['LegacyFinal.png']);
        expect(settingsAfter.extension_settings.gallery.folders).toEqual({ 'LegacyFinal.png': 'CustomLegacyGallery' });
        expect(settingsAfter.power_user.persona_descriptions['user.png'].connections).toEqual([
            { type: 'character', id: 'LegacyFinal.png' },
        ]);
        expect(settingsAfter.world_info_settings.world_info.charLore).toEqual([
            { name: 'LegacyFinal', extraBooks: ['SomeLore'] },
        ]);
    });

    test('POST /api/characters/batch-favorite toggles fav across multiple avatars, isolates missing avatars, and validates inputs', async () => {
        const owner = ownerObj();
        seedCard(harness.dirs.characters, 'Alpha.png', { name: 'Alpha', fav: false, extraExtensions: { customKey: 'keep-alpha' } });
        seedCard(harness.dirs.characters, 'Beta.png', { name: 'Beta', fav: false, extraExtensions: { customKey: 'keep-beta' } });

        const favRes = await request(harness.server)
            .post('/api/characters/batch-favorite')
            .send({ avatars: ['Alpha.png', 'Missing.png', 'Beta.png'], fav: true })
            .expect(200);

        expect(favRes.body.ok).toBe(true);
        expect(favRes.body.fav).toBe(true);
        expect(new Set(favRes.body.updated)).toEqual(new Set(['Alpha.png', 'Beta.png']));
        expect(favRes.body.failed).toEqual(['Missing.png']);

        const alphaAfterFav = await getCharacter(owner, 'Alpha.png');
        const betaAfterFav = await getCharacter(owner, 'Beta.png');
        expect(alphaAfterFav.fav).toBe(true);
        expect(alphaAfterFav.data.extensions.fav).toBe(true);
        expect(alphaAfterFav.data.extensions.customKey).toBe('keep-alpha');
        expect(betaAfterFav.data.extensions.fav).toBe(true);
        expect(betaAfterFav.data.extensions.customKey).toBe('keep-beta');

        const unfavRes = await request(harness.server)
            .post('/api/characters/batch-favorite')
            .send({ avatars: ['Alpha.png', 'Beta.png'], fav: false })
            .expect(200);
        expect(new Set(unfavRes.body.updated)).toEqual(new Set(['Alpha.png', 'Beta.png']));
        expect((await getCharacter(owner, 'Alpha.png')).data.extensions.fav).toBe(false);
        expect((await getCharacter(owner, 'Beta.png')).data.extensions.fav).toBe(false);

        // Input validation -> 400
        await request(harness.server).post('/api/characters/batch-favorite').send({ avatars: [], fav: true }).expect(400);
        await request(harness.server).post('/api/characters/batch-favorite').send({ avatars: 'Alpha.png', fav: true }).expect(400);
        await request(harness.server).post('/api/characters/batch-favorite').send({ avatars: ['Alpha.png'], fav: 'yes' }).expect(400);
        await request(harness.server).post('/api/characters/batch-favorite').send({ avatars: ['../evil.png'], fav: true }).expect(400);

        setReadOnly(true);
        const roRes = await request(harness.server)
            .post('/api/characters/batch-favorite')
            .send({ avatars: ['Alpha.png'], fav: true })
            .expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
    });

    test('POST /api/characters/batch-duplicate deduplicates inputs, returns { sourceAvatar, avatar, character } entries, and isolates missing avatars', async () => {
        const owner = ownerObj();
        seedCard(harness.dirs.characters, 'One.png', { name: 'One', fav: true });
        seedCard(harness.dirs.characters, 'Two.png', { name: 'Two', fav: false });

        const res = await request(harness.server)
            .post('/api/characters/batch-duplicate')
            .send({ avatars: ['One.png', 'Ghost.png', 'One.png', 'Two.png'] })
            .expect(200);

        expect(res.body.ok).toBe(true);
        expect(res.body.failed).toEqual([
            expect.objectContaining({ avatar: 'Ghost.png', code: 'not_found' }),
        ]);
        expect(res.body.created).toHaveLength(2);
        expect(res.body.created.map((entry) => ({
            sourceAvatar: entry.sourceAvatar,
            avatar: entry.avatar,
        }))).toEqual([
            { sourceAvatar: 'One.png', avatar: 'One_1.png' },
            { sourceAvatar: 'Two.png', avatar: 'Two_1.png' },
        ]);

        const expectedOneCopy = await getCharacter(owner, 'One_1.png');
        const expectedTwoCopy = await getCharacter(owner, 'Two_1.png');
        expect(res.body.created[0]).toEqual({
            sourceAvatar: 'One.png',
            avatar: 'One_1.png',
            character: expectedOneCopy,
        });
        expect(res.body.created[1]).toEqual({
            sourceAvatar: 'Two.png',
            avatar: 'Two_1.png',
            character: expectedTwoCopy,
        });
        await expect(getCharacter(owner, 'One_2.png')).rejects.toThrow();

        // Input validation -> 400
        await request(harness.server).post('/api/characters/batch-duplicate').send({ avatars: [] }).expect(400);
        await request(harness.server).post('/api/characters/batch-duplicate').send({ avatars: 'One.png' }).expect(400);
        await request(harness.server).post('/api/characters/batch-duplicate').send({ avatars: ['../evil.png'] }).expect(400);

        setReadOnly(true);
        const roRes = await request(harness.server)
            .post('/api/characters/batch-duplicate')
            .send({ avatars: ['One.png'] })
            .expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
    });

    test('renameCharacterAtomic updates legacy solo and group chats lacking chat_metadata.integrity', async () => {
        const owner = ownerObj();
        seedCard(harness.dirs.characters, 'LegacyInt.png', { name: 'LegacyInt' });

        await getChatRepo().saveRaw(
            harness.handle,
            'LegacyInt',
            'legacy-solo',
            {
                header: { user_name: 'Tester', character_name: 'LegacyInt', chat_metadata: {} },
                body: [{ name: 'LegacyInt', is_user: false, mes: 'Solo watch.' }],
                integrity: '',
                updatedAt: Date.now(),
                createdAt: Date.now(),
            },
            { isGroup: false },
        );

        await getGroupRepo().save(harness.handle, 'grp-legacy-int', {
            id: 'grp-legacy-int',
            name: 'Legacy Watch',
            members: ['LegacyInt.png'],
            disabled_members: [],
            chats: ['legacy-group-chat'],
            chat_id: 'legacy-group-chat',
        });

        await getChatRepo().saveRaw(
            harness.handle,
            '',
            'legacy-group-chat',
            {
                header: { user_name: 'Tester', character_name: 'Legacy Watch', chat_metadata: {} },
                body: [{ name: 'LegacyInt', is_user: false, original_avatar: 'LegacyInt.png', force_avatar: 'characters/LegacyInt.png', mes: 'Group watch.' }],
                integrity: '',
                updatedAt: Date.now(),
                createdAt: Date.now(),
            },
            { isGroup: true, groupId: 'legacy-group-chat' },
        );

        const result = await renameCharacterAtomic(owner, {
            avatarUrl: 'LegacyInt.png',
            newName: 'LegacyRenamed',
            renameChats: true,
            renameSprites: true,
        });

        expect(result.newAvatar).toBe('LegacyRenamed.png');
        const soloAfter = await getChatRepo().get(harness.handle, 'LegacyRenamed', 'legacy-solo', { isGroup: false });
        expect(soloAfter.body[0].name).toBe('LegacyRenamed');
        expect(typeof soloAfter.integrity).toBe('string');
        expect(soloAfter.integrity.length).toBeGreaterThan(0);

        const groupChatAfter = await getChatRepo().get(harness.handle, '', 'legacy-group-chat', { isGroup: true, groupId: 'legacy-group-chat' });
        expect(groupChatAfter.body[0].name).toBe('LegacyRenamed');
        expect(groupChatAfter.body[0].original_avatar).toBe('LegacyRenamed.png');
    });

    test('renameCharacterAtomic persists renamedActiveChat to the renamed PNG card across cache invalidation and reload', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const oldPng = seedCard(harness.dirs.characters, 'OldHero.png', {
            name: 'OldHero',
            chat: 'OldHero - 2026-01-01',
        });

        await chatRepo.save(
            harness.handle,
            'OldHero',
            'OldHero - 2026-01-01',
            { user_name: 'Tester', character_name: 'OldHero', chat_metadata: {} },
            [{ name: 'OldHero', is_user: false, mes: 'Active greeting' }],
            null,
        );

        const res = await request(harness.server)
            .post('/api/characters/rename-atomic')
            .send({
                avatarUrl: 'OldHero.png',
                newName: 'NewHero',
                renameChats: true,
                renameChatFiles: true,
                activeChat: 'OldHero - 2026-01-01',
            })
            .expect(200);

        expect(res.body.newAvatar).toBe('NewHero.png');
        expect(res.body.character.chat).toBe('NewHero - 2026-01-01');
        expect(res.body.renamedChatFiles).toEqual([
            {
                oldBase: 'OldHero - 2026-01-01',
                newBase: 'NewHero - 2026-01-01',
                oldFileName: 'OldHero - 2026-01-01.jsonl',
                newFileName: 'NewHero - 2026-01-01.jsonl',
            },
        ]);

        const newPng = path.join(harness.dirs.characters, 'NewHero.png');
        expect(fs.existsSync(oldPng)).toBe(false);
        expect(fs.existsSync(newPng)).toBe(true);
        expect(JSON.parse(readCardChunk(fs.readFileSync(newPng))).chat).toBe('NewHero - 2026-01-01');

        // Force full cache eviction and reload via getCharacter & getCharactersSnapshot.
        invalidateCharacterCardMemoryCache([newPng]);
        invalidateAllCharacterCaches(harness.handle, {
            filePaths: [newPng],
            avatars: ['NewHero.png'],
        });

        const reloaded = await getCharacter(owner, 'NewHero.png');
        expect(reloaded.chat).toBe('NewHero - 2026-01-01');

        const snapshot = await getCharactersSnapshot(owner);
        const snapshotEntry = snapshot.find((c) => c.avatar === 'NewHero.png');
        expect(snapshotEntry?.chat).toBe('NewHero - 2026-01-01');
    });
});
