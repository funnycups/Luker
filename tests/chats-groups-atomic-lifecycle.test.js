import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as chatsRouter } from '../src/endpoints/chats.js';
import { router as groupsRouter } from '../src/endpoints/groups.js';
import { router as trashRouter } from '../src/endpoints/trash.js';
import { getCharacter } from '../src/characters/service.js';
import { diskCache } from '../src/characters/cache.js';
import { ensureRecentChatIndex } from '../src/chats/recent-index.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, getWorldInfoRepo, setReadOnly } from '../src/storage/index.js';
import { resolveUserTrashRoot } from '../src/trash/service.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function seedCard(charsDir, avatarFile, { name, chat = '', world = '' } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const data = {
        name,
        description: `Card for ${name}`,
        extensions: world ? { world } : {},
    };
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        description: data.description,
        ...(chat ? { chat } : {}),
        data,
    };
    const filePath = path.join(charsDir, avatarFile);
    fs.writeFileSync(filePath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return filePath;
}

function writeFile(targetPath, content = 'media-bytes') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    return targetPath;
}

function makeChatHeader({ characterName = 'Alice', worldInfo = '' } = {}) {
    return {
        user_name: 'User',
        character_name: characterName,
        create_date: '2026-12-17T10:00:00.000Z',
        chat_metadata: {
            ...(worldInfo ? { world_info: worldInfo } : {}),
        },
    };
}

function makeMessages(sender, texts, baseTimestamp = Date.parse('2026-12-17T10:00:00.000Z')) {
    return texts.map((mes, idx) => ({
        name: idx % 2 === 0 ? 'User' : sender,
        is_user: idx % 2 === 0,
        is_system: false,
        send_date: new Date(baseTimestamp + (idx + 1) * 1000).toISOString(),
        mes,
    }));
}

afterAll(() => {
    diskCache.dispose();
});

describe.each(ENDPOINT_HARNESSES)('atomic chat and group lifecycle on $name', ({ mode }) => {
    let harness;
    let idempotency;

    function ownerObj() {
        return {
            handle: harness.handle,
            directories: harness.dirs,
        };
    }

    beforeEach(async () => {
        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/chats', chatsRouter);
                app.use('/api/groups', groupsRouter);
                app.use('/api/trash', trashRouter);
                app.use(storageErrorHandler);
            },
        });
    });

    afterEach(() => {
        setReadOnly(false);
        idempotency?.dispose();
        jest.restoreAllMocks();
    });

    test('POST /api/chats/delete-atomic trashes solo chat, sidecars, selected media, bound lorebook + settings, selects fallback PNG chat pointer, and restores/commits cleanly', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'chat-2', world: 'SurvivorLore' });

        await worldRepo.save(harness.handle, 'ChatLore', {
            entries: { 0: { uid: 0, key: ['chat'], content: 'Chat-bound lore' } },
        });
        await worldRepo.save(harness.handle, 'SurvivorLore', {
            entries: { 0: { uid: 0, key: ['surv'], content: 'Keep this lore' } },
        });

        await settingsRepo.save(harness.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [
                        { name: 'Alice', extraBooks: ['ChatLore', 'SurvivorLore'] },
                        { name: 'Bob', extraBooks: ['ChatLore'] },
                    ],
                    globalSelect: ['ChatLore', 'SurvivorLore'],
                    pinnedWorlds: ['ChatLore'],
                },
            },
            power_user: {
                persona_description_lorebook: 'ChatLore',
                persona_descriptions: {
                    'user.png': { description: 'Hero', lorebook: 'ChatLore' },
                },
            },
        });

        const oldHeader = makeChatHeader({ characterName: 'Alice' });
        const oldMsgs = makeMessages('Alice', ['Earlier hello', 'Earlier reply'], Date.parse('2026-12-16T10:00:00.000Z'));
        await chatRepo.save(harness.handle, 'Alice', 'chat-1', oldHeader, oldMsgs, null, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'chat-1', 'memory', { kept: 1 }, { isGroup: false });

        const targetHeader = makeChatHeader({ characterName: 'Alice', worldInfo: 'ChatLore' });
        const targetMsgs = makeMessages('Alice', ['Latest hi', 'Latest reply'], Date.parse('2026-12-17T10:00:00.000Z'));
        await chatRepo.save(harness.handle, 'Alice', 'chat-2', targetHeader, targetMsgs, null, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'chat-2', 'memory', { turn: 9 }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'chat-2', 'variables', { score: 42 }, { isGroup: false });

        const mediaDisk = writeFile(path.join(harness.dirs.userImages, 'Alice', 'scene.png'), 'png-bytes');
        const keepMediaDisk = writeFile(path.join(harness.dirs.userImages, 'Alice', 'keep.png'), 'keep-bytes');

        const initialRecent = await ensureRecentChatIndex(owner);
        expect([...initialRecent.values()].some((e) => e.file_id === 'chat-2')).toBe(true);

        const deleteRes = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .set('X-Idempotency-Key', 'chat-del-1')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'chat-2.jsonl',
                mediaPaths: ['/user/images/Alice/scene.png'],
                deleteLorebook: 'ChatLore',
                selectFallbackChat: true,
                undoable: true,
            })
            .expect(200);

        expect(deleteRes.body.ok).toBe(true);
        expect(typeof deleteRes.body.undoToken).toBe('string');
        expect(deleteRes.body.deletedChat).toBe('chat-2');
        expect(deleteRes.body.nextChatFile).toBe('chat-1');
        expect(deleteRes.body.deletedMediaPaths).toEqual(['/user/images/Alice/scene.png']);
        expect(deleteRes.body.deletedLorebook).toBe('ChatLore');
        expect(deleteRes.body.settingsDelta.operations.length).toBeGreaterThan(0);

        // Idempotent replay returns identical result.
        const replayRes = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .set('X-Idempotency-Key', 'chat-del-1')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'chat-2.jsonl',
                mediaPaths: ['/user/images/Alice/scene.png'],
                deleteLorebook: 'ChatLore',
                selectFallbackChat: true,
                undoable: true,
            })
            .expect(200);
        expect(replayRes.body).toEqual(deleteRes.body);

        // Verify post-delete state.
        expect(await chatRepo.get(harness.handle, 'Alice', 'chat-2', { isGroup: false })).toBeNull();
        expect(await chatRepo.listStateNamespaces(harness.handle, 'Alice', 'chat-2', { isGroup: false })).toEqual([]);
        expect(await chatRepo.get(harness.handle, 'Alice', 'chat-1', { isGroup: false })).not.toBeNull();
        expect(await chatRepo.getState(harness.handle, 'Alice', 'chat-1', 'memory', { isGroup: false })).toEqual({ kept: 1 });
        expect(fs.existsSync(mediaDisk)).toBe(false);
        expect(fs.existsSync(keepMediaDisk)).toBe(true);
        expect(await worldRepo.get(harness.handle, 'ChatLore')).toBeNull();
        expect(await worldRepo.get(harness.handle, 'SurvivorLore')).not.toBeNull();

        const updatedCard = await getCharacter(owner, 'Alice.png');
        expect(updatedCard.chat).toBe('chat-1');

        const liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['SurvivorLore'] },
        ]);
        expect(liveSettings.world_info_settings.world_info.globalSelect).toEqual(['SurvivorLore']);
        expect(liveSettings.world_info_settings.world_info.pinnedWorlds).toEqual([]);
        expect(liveSettings.power_user.persona_description_lorebook).toBe('');
        expect(liveSettings.power_user.persona_descriptions['user.png'].lorebook).toBe('');

        // Restore via /api/trash/restore.
        const restoreRes = await request(harness.server)
            .post('/api/trash/restore')
            .set('X-Idempotency-Key', 'chat-restore-1')
            .send({ tokenId: deleteRes.body.undoToken })
            .expect(200);

        expect(restoreRes.body.ok).toBe(true);
        expect(restoreRes.body.kind).toBe('chat');

        const restoredChat = await chatRepo.get(harness.handle, 'Alice', 'chat-2', { isGroup: false });
        expect(restoredChat).not.toBeNull();
        expect(restoredChat.body).toEqual(targetMsgs);
        expect(await chatRepo.getState(harness.handle, 'Alice', 'chat-2', 'memory', { isGroup: false })).toEqual({ turn: 9 });
        expect(await chatRepo.getState(harness.handle, 'Alice', 'chat-2', 'variables', { isGroup: false })).toEqual({ score: 42 });
        expect(fs.readFileSync(mediaDisk, 'utf8')).toBe('png-bytes');
        expect(await worldRepo.get(harness.handle, 'ChatLore')).toEqual({
            entries: { 0: { uid: 0, key: ['chat'], content: 'Chat-bound lore' } },
        });

        const restoredCard = await getCharacter(owner, 'Alice.png');
        expect(restoredCard.chat).toBe('chat-2');

        const restoredSettings = await settingsRepo.get(harness.handle);
        expect(restoredSettings.world_info_settings.world_info.globalSelect).toEqual(['ChatLore', 'SurvivorLore']);
        expect(restoredSettings.world_info_settings.world_info.pinnedWorlds).toEqual(['ChatLore']);
        expect(restoredSettings.power_user.persona_description_lorebook).toBe('ChatLore');
        expect(restoredSettings.power_user.persona_descriptions['user.png'].lorebook).toBe('ChatLore');
        expect(restoredSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['SurvivorLore', 'ChatLore'] },
            { name: 'Bob', extraBooks: ['ChatLore'] },
        ]);

        // Delete again and commit trash entry permanently.
        const deleteAgainRes = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .send({ avatarUrl: 'Alice.png', chatFile: 'chat-2', undoable: true })
            .expect(200);
        await request(harness.server)
            .post('/api/trash/commit')
            .send({ tokenId: deleteAgainRes.body.undoToken })
            .expect(200);
        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: deleteAgainRes.body.undoToken })
            .expect(404);
    });

    test('POST /api/chats/delete-atomic preserves concurrent chat switch on restore and handles last-chat fallback cleanly', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        seedCard(harness.dirs.characters, 'Solo.png', { name: 'Solo', chat: 'only-chat' });

        await chatRepo.save(
            harness.handle,
            'Solo',
            'only-chat',
            makeChatHeader({ characterName: 'Solo' }),
            makeMessages('Solo', ['One message']),
            null,
            { isGroup: false },
        );

        const res = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .send({
                avatarUrl: 'Solo.png',
                chatFile: 'only-chat',
                selectFallbackChat: true,
                undoable: true,
            })
            .expect(200);

        expect(res.body.nextChatFile).toBeNull();
        expect((await getCharacter(owner, 'Solo.png')).chat).toBe('');

        // Restore brings back PNG chat pointer because nothing replaced it.
        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: res.body.undoToken })
            .expect(200);
        expect((await getCharacter(owner, 'Solo.png')).chat).toBe('only-chat');

        // Delete again, then create/switch to a brand new chat before restoring.
        const res2 = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .send({
                avatarUrl: 'Solo.png',
                chatFile: 'only-chat',
                selectFallbackChat: true,
                undoable: true,
            })
            .expect(200);

        await chatRepo.save(
            harness.handle,
            'Solo',
            'brand-new-chat',
            makeChatHeader({ characterName: 'Solo' }),
            makeMessages('Solo', ['Fresh chat']),
            null,
            { isGroup: false },
        );
        seedCard(harness.dirs.characters, 'Solo.png', { name: 'Solo', chat: 'brand-new-chat' });

        await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: res2.body.undoToken })
            .expect(200);

        expect(await chatRepo.get(harness.handle, 'Solo', 'only-chat', { isGroup: false })).not.toBeNull();
        expect((await getCharacter(owner, 'Solo.png')).chat).toBe('brand-new-chat');
    });

    test('POST /api/chats/group/delete-atomic trashes group chat, updates GroupRepo, and set-merges on restore without clobbering newly created group chat', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const worldRepo = getWorldInfoRepo();

        await worldRepo.save(harness.handle, 'GroupChatLore', {
            entries: { 0: { uid: 0, key: ['grp'], content: 'Group chat lore' } },
        });

        await groupRepo.save(harness.handle, 'grp-1', {
            id: 'grp-1',
            name: 'Council',
            members: ['Alice.png'],
            disabled_members: [],
            chats: ['gc-1', 'gc-2'],
            chat_id: 'gc-2',
        });

        await chatRepo.save(
            harness.handle,
            '',
            'gc-1',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['Old group chat']),
            null,
            { isGroup: true, groupId: 'gc-1' },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'gc-2',
            makeChatHeader({ characterName: 'unused', worldInfo: 'GroupChatLore' }),
            makeMessages('Alice', ['Deleted group chat']),
            null,
            { isGroup: true, groupId: 'gc-2' },
        );
        await chatRepo.setState(harness.handle, '', 'gc-2', 'orchestrator', { step: 3 }, { isGroup: true, groupId: 'gc-2' });

        const mediaDisk = writeFile(path.join(harness.dirs.userImages, 'group', 'img.png'), 'grp-img');

        const delRes = await request(harness.server)
            .post('/api/chats/group/delete-atomic')
            .set('X-Idempotency-Key', 'grp-chat-del-1')
            .send({
                groupId: 'grp-1',
                chatFile: 'gc-2',
                mediaPaths: ['/user/images/group/img.png'],
                deleteLorebook: 'GroupChatLore',
                selectFallbackChat: true,
                undoable: true,
            })
            .expect(200);

        expect(delRes.body.ok).toBe(true);
        expect(delRes.body.deletedChat).toBe('gc-2');
        expect(delRes.body.nextChatFile).toBe('gc-1');
        expect(delRes.body.updatedGroup.chats).toEqual(['gc-1']);
        expect(delRes.body.updatedGroup.chat_id).toBe('gc-1');
        expect(delRes.body.deletedLorebook).toBe('GroupChatLore');
        expect(await chatRepo.get(harness.handle, '', 'gc-2', { isGroup: true, groupId: 'gc-2' })).toBeNull();
        expect(await worldRepo.get(harness.handle, 'GroupChatLore')).toBeNull();
        expect(fs.existsSync(mediaDisk)).toBe(false);

        // Create a brand new group chat during the Undo window.
        await chatRepo.save(
            harness.handle,
            '',
            'gc-new',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['Concurrent new chat']),
            null,
            { isGroup: true, groupId: 'gc-new' },
        );
        const liveGroupBeforeRestore = await groupRepo.get(harness.handle, 'grp-1');
        await groupRepo.save(harness.handle, 'grp-1', {
            ...liveGroupBeforeRestore,
            chats: [...liveGroupBeforeRestore.chats, 'gc-new'],
            chat_id: 'gc-new',
        });

        const restoreRes = await request(harness.server)
            .post('/api/trash/restore')
            .set('X-Idempotency-Key', 'grp-chat-restore-1')
            .send({ tokenId: delRes.body.undoToken })
            .expect(200);

        expect(restoreRes.body.ok).toBe(true);
        expect(restoreRes.body.kind).toBe('group_chat');

        const restoredGroup = await groupRepo.get(harness.handle, 'grp-1');
        expect(restoredGroup.chats).toEqual(['gc-1', 'gc-new', 'gc-2']);
        expect(restoredGroup.chat_id).toBe('gc-new');

        const restoredGc2 = await chatRepo.get(harness.handle, '', 'gc-2', { isGroup: true, groupId: 'gc-2' });
        expect(restoredGc2).not.toBeNull();
        expect(await chatRepo.getState(harness.handle, '', 'gc-2', 'orchestrator', { isGroup: true, groupId: 'gc-2' })).toEqual({ step: 3 });
        expect(fs.readFileSync(mediaDisk, 'utf8')).toBe('grp-img');
        expect(await worldRepo.get(harness.handle, 'GroupChatLore')).not.toBeNull();
    });

    test('POST /api/groups/delete-atomic trashes group, all group chats + sidecars, tag_map[groupId], and restores or conflicts 409', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const settingsRepo = getSettingsRepo();

        await groupRepo.save(harness.handle, 'g-doom', {
            id: 'g-doom',
            name: 'Doomed Group',
            members: ['Alice.png'],
            disabled_members: [],
            chats: ['gd-1', 'gd-2'],
            chat_id: 'gd-2',
            date_added: 1700000123456,
        });
        await chatRepo.save(
            harness.handle,
            '',
            'gd-1',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['First group chat']),
            null,
            { isGroup: true, groupId: 'gd-1' },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'gd-2',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['Second group chat']),
            null,
            { isGroup: true, groupId: 'gd-2' },
        );
        await chatRepo.setState(harness.handle, '', 'gd-2', 'memory_graph', { nodes: [{ id: 'n1' }] }, { isGroup: true, groupId: 'gd-2' });

        await settingsRepo.save(harness.handle, {
            active_group: 'g-doom',
            tag_map: {
                'g-doom': ['tag-rpg', 'tag-group'],
                'Alice.png': ['tag-keep'],
            },
        });

        const delRes = await request(harness.server)
            .post('/api/groups/delete-atomic')
            .set('X-Idempotency-Key', 'group-del-1')
            .send({ groupId: 'g-doom', undoable: true })
            .expect(200);

        expect(delRes.body.ok).toBe(true);
        expect(delRes.body.deletedGroupId).toBe('g-doom');
        expect(delRes.body.deletedChats).toEqual(['gd-1', 'gd-2']);
        expect(delRes.body.settingsDelta.operations).toEqual(
            expect.arrayContaining([
                { op: 'remove', path: '/tag_map/g-doom' },
                { op: 'remove', path: '/active_group' },
            ]),
        );

        expect(await groupRepo.get(harness.handle, 'g-doom')).toBeNull();
        expect(await chatRepo.get(harness.handle, '', 'gd-1', { isGroup: true, groupId: 'gd-1' })).toBeNull();
        expect(await chatRepo.get(harness.handle, '', 'gd-2', { isGroup: true, groupId: 'gd-2' })).toBeNull();
        expect(await chatRepo.listStateNamespaces(harness.handle, '', 'gd-2', { isGroup: true, groupId: 'gd-2' })).toEqual([]);
        const settingsAfterDelete = await settingsRepo.get(harness.handle);
        expect(settingsAfterDelete.tag_map).toEqual({ 'Alice.png': ['tag-keep'] });
        expect(settingsAfterDelete.active_group).toBeUndefined();

        // Restore full group + chats + sidecars + tag_map.
        const restoreRes = await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: delRes.body.undoToken })
            .expect(200);

        expect(restoreRes.body.ok).toBe(true);
        expect(restoreRes.body.kind).toBe('group');

        const restoredGroup = await groupRepo.get(harness.handle, 'g-doom');
        expect(restoredGroup).toMatchObject({
            id: 'g-doom',
            name: 'Doomed Group',
            chats: ['gd-1', 'gd-2'],
            chat_id: 'gd-2',
            date_added: 1700000123456,
        });
        expect(await chatRepo.get(harness.handle, '', 'gd-1', { isGroup: true, groupId: 'gd-1' })).not.toBeNull();
        expect(await chatRepo.get(harness.handle, '', 'gd-2', { isGroup: true, groupId: 'gd-2' })).not.toBeNull();
        expect(await chatRepo.getState(harness.handle, '', 'gd-2', 'memory_graph', { isGroup: true, groupId: 'gd-2' })).toEqual({
            nodes: [{ id: 'n1' }],
        });
        const settingsAfterRestore = await settingsRepo.get(harness.handle);
        expect(settingsAfterRestore.tag_map).toEqual({
            'Alice.png': ['tag-keep'],
            'g-doom': ['tag-rpg', 'tag-group'],
        });
        expect(settingsAfterRestore.active_group).toBe('g-doom');

        // Delete again, recreate same group ID, then restore -> 409 restore_collision.
        const delRes2 = await request(harness.server)
            .post('/api/groups/delete-atomic')
            .send({ groupId: 'g-doom', undoable: true })
            .expect(200);

        await groupRepo.save(harness.handle, 'g-doom', {
            id: 'g-doom',
            name: 'Recreated Group',
            members: [],
            chats: [],
            chat_id: '',
        });

        const collisionRes = await request(harness.server)
            .post('/api/trash/restore')
            .send({ tokenId: delRes2.body.undoToken })
            .expect(409);
        expect(collisionRes.body.code).toBe('restore_collision');
        expect((await groupRepo.get(harness.handle, 'g-doom')).name).toBe('Recreated Group');
    });

    test('POST /api/chats/rename-atomic atomically renames solo and group chats + sidecars + PNG/GroupRepo pointers', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        // 1. Solo active + inactive chat rename
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'solo-old' });
        await chatRepo.save(
            harness.handle,
            'Alice',
            'solo-old',
            makeChatHeader({ characterName: 'Alice' }),
            makeMessages('Alice', ['Active msg']),
            null,
            { isGroup: false },
        );
        await chatRepo.setState(harness.handle, 'Alice', 'solo-old', 'notes', { pin: true }, { isGroup: false });

        await chatRepo.save(
            harness.handle,
            'Alice',
            'past-old',
            makeChatHeader({ characterName: 'Alice' }),
            makeMessages('Alice', ['Inactive msg']),
            null,
            { isGroup: false },
        );

        const soloRes = await request(harness.server)
            .post('/api/chats/rename-atomic')
            .set('X-Idempotency-Key', 'rename-solo-1')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                oldFileName: 'solo-old.jsonl',
                newFileName: 'solo-new.jsonl',
            })
            .expect(200);

        expect(soloRes.body).toMatchObject({
            ok: true,
            sanitizedFileName: 'solo-new',
            oldFileName: 'solo-old',
            newFileName: 'solo-new',
            updatedCharacterChat: 'solo-new',
        });
        expect(await chatRepo.get(harness.handle, 'Alice', 'solo-old', { isGroup: false })).toBeNull();
        expect(await chatRepo.get(harness.handle, 'Alice', 'solo-new', { isGroup: false })).not.toBeNull();
        expect(await chatRepo.getState(harness.handle, 'Alice', 'solo-new', 'notes', { isGroup: false })).toEqual({ pin: true });
        expect((await getCharacter(owner, 'Alice.png')).chat).toBe('solo-new');

        // Renaming inactive chat must not hijack PNG active pointer.
        const inactiveRes = await request(harness.server)
            .post('/api/chats/rename-atomic')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                oldFileName: 'past-old',
                newFileName: 'past-new',
            })
            .expect(200);
        expect(inactiveRes.body.updatedCharacterChat).toBeNull();
        expect((await getCharacter(owner, 'Alice.png')).chat).toBe('solo-new');

        // 2. Group chat rename
        await groupRepo.save(harness.handle, 'g-ren', {
            id: 'g-ren',
            name: 'Rename Group',
            members: ['Alice.png'],
            chats: ['gc-old', 'gc-other'],
            chat_id: 'gc-old',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'gc-old',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['Group rename msg']),
            null,
            { isGroup: true, groupId: 'gc-old' },
        );
        await chatRepo.setState(harness.handle, '', 'gc-old', 'varops', { seq: 5 }, { isGroup: true, groupId: 'gc-old' });

        const grpRes = await request(harness.server)
            .post('/api/chats/rename-atomic')
            .set('X-Idempotency-Key', 'rename-grp-1')
            .send({
                isGroup: true,
                groupId: 'g-ren',
                oldFileName: 'gc-old',
                newFileName: 'gc-new',
            })
            .expect(200);

        expect(grpRes.body.ok).toBe(true);
        expect(grpRes.body.sanitizedFileName).toBe('gc-new');
        expect(grpRes.body.updatedGroup.chats).toEqual(['gc-new', 'gc-other']);
        expect(grpRes.body.updatedGroup.chat_id).toBe('gc-new');

        expect(await chatRepo.get(harness.handle, '', 'gc-old', { isGroup: true, groupId: 'gc-old' })).toBeNull();
        expect(await chatRepo.get(harness.handle, '', 'gc-new', { isGroup: true, groupId: 'gc-new' })).not.toBeNull();
        expect(await chatRepo.getState(harness.handle, '', 'gc-new', 'varops', { isGroup: true, groupId: 'gc-new' })).toEqual({ seq: 5 });

        const savedGroup = await groupRepo.get(harness.handle, 'g-ren');
        expect(savedGroup.chats).toEqual(['gc-new', 'gc-other']);
        expect(savedGroup.chat_id).toBe('gc-new');

        // Conflict when target exists.
        const conflictRes = await request(harness.server)
            .post('/api/chats/rename-atomic')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                oldFileName: 'solo-new',
                newFileName: 'past-new',
            })
            .expect(409);
        expect(conflictRes.body.error).toBe('target_name_exists');

        // Missing source -> 404.
        const missingRes = await request(harness.server)
            .post('/api/chats/rename-atomic')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                oldFileName: 'does-not-exist',
                newFileName: 'anything',
            })
            .expect(404);
        expect(missingRes.body.error).toBe('chat_not_found');
    });

    test('POST /api/chats/group/list returns metadata summaries for all existing chats in group.chats in one call', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        await groupRepo.save(harness.handle, 'g-list', {
            id: 'g-list',
            name: 'List Group',
            members: [],
            chats: ['gc-a', 'gc-b', 'gc-unsaved'],
            chat_id: 'gc-b',
        });

        await chatRepo.save(
            harness.handle,
            '',
            'gc-a',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['Hello A']),
            null,
            { isGroup: true, groupId: 'gc-a' },
        );
        await chatRepo.save(
            harness.handle,
            '',
            'gc-b',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Bob', ['First B', 'Second B']),
            null,
            { isGroup: true, groupId: 'gc-b' },
        );

        const listRes = await request(harness.server)
            .post('/api/chats/group/list')
            .send({ groupId: 'g-list' })
            .expect(200);

        expect(Array.isArray(listRes.body)).toBe(true);
        expect(listRes.body).toHaveLength(2);
        expect(listRes.body[0]).toMatchObject({
            file_id: 'gc-a',
            file_name: 'gc-a.jsonl',
            chat_items: 1,
            mes: 'Hello A',
        });
        expect(typeof listRes.body[0].file_size).toBe('string');
        expect(typeof listRes.body[0].last_mes).toBe('string');
        expect(typeof listRes.body[0].sort_time).toBe('number');
        expect(listRes.body[1]).toMatchObject({
            file_id: 'gc-b',
            file_name: 'gc-b.jsonl',
            chat_items: 2,
            mes: 'Second B',
        });

        await request(harness.server)
            .post('/api/chats/group/list')
            .send({ groupId: 'missing-group' })
            .expect(404);
    });

    test('rejects media path traversal, symlink escapes, and read-only mutations with zero side effects', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'c1' });
        await chatRepo.save(
            harness.handle,
            'Alice',
            'c1',
            makeChatHeader({ characterName: 'Alice' }),
            makeMessages('Alice', ['Safe msg']),
            null,
            { isGroup: false },
        );
        const outsideSecret = writeFile(path.join(harness.dirs.root, 'secret.txt'), 'keep-secret');
        writeFile(path.join(harness.dirs.userImages, '_sandbox_tmp', 'tmp.png'), 'tmp');
        const linkPath = path.join(harness.dirs.userImages, 'Alice', 'escape-link.png');
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        fs.symlinkSync(outsideSecret, linkPath);

        for (const badPath of [
            '/../../secret.txt',
            '/user/characters/Alice.png',
            '/user/images/_sandbox_tmp/tmp.png',
            '/user/images/Alice/escape-link.png',
            'relative/path.png',
        ]) {
            await request(harness.server)
                .post('/api/chats/delete-atomic')
                .send({
                    avatarUrl: 'Alice.png',
                    chatFile: 'c1',
                    mediaPaths: [badPath],
                })
                .expect(400);
        }
        expect(fs.existsSync(outsideSecret)).toBe(true);
        expect(await chatRepo.get(harness.handle, 'Alice', 'c1', { isGroup: false })).not.toBeNull();

        await groupRepo.save(harness.handle, 'g-ro', {
            id: 'g-ro',
            name: 'RO Group',
            members: [],
            chats: ['gc-ro'],
            chat_id: 'gc-ro',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'gc-ro',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Alice', ['RO']),
            null,
            { isGroup: true, groupId: 'g-ro' },
        );

        setReadOnly(true);
        for (const [endpoint, payload] of [
            ['/api/chats/delete-atomic', { avatarUrl: 'Alice.png', chatFile: 'c1' }],
            ['/api/chats/group/delete-atomic', { groupId: 'g-ro', chatFile: 'gc-ro' }],
            ['/api/chats/rename-atomic', { isGroup: false, avatarUrl: 'Alice.png', oldFileName: 'c1', newFileName: 'c2' }],
            ['/api/groups/delete-atomic', { groupId: 'g-ro' }],
        ]) {
            const roRes = await request(harness.server).post(endpoint).send(payload).expect(503);
            expect(roRes.body.error).toBe('storage_read_only');
        }
    });

    test('rolls back chat, sidecars, media, PNG pointer, and trash entry on mid-operation failure', async () => {
        const owner = ownerObj();
        const chatRepo = getChatRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'c-fail' });
        await worldRepo.save(harness.handle, 'FailLore', { entries: { 0: { uid: 0, content: 'stay' } } });
        await settingsRepo.save(harness.handle, {
            world_info_settings: {
                world_info: { globalSelect: ['FailLore'] },
            },
        });
        await chatRepo.save(
            harness.handle,
            'Alice',
            'c-fail',
            makeChatHeader({ characterName: 'Alice', worldInfo: 'FailLore' }),
            makeMessages('Alice', ['Rollback me']),
            null,
            { isGroup: false },
        );
        await chatRepo.setState(harness.handle, 'Alice', 'c-fail', 'memory', { ok: true }, { isGroup: false });
        const mediaDisk = writeFile(path.join(harness.dirs.userImages, 'Alice', 'rb.png'), 'rb-bytes');

        jest.spyOn(settingsRepo, 'patch').mockRejectedValueOnce(new Error('Simulated settings patch failure'));

        await request(harness.server)
            .post('/api/chats/delete-atomic')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'c-fail',
                mediaPaths: ['/user/images/Alice/rb.png'],
                deleteLorebook: 'FailLore',
                selectFallbackChat: true,
                undoable: true,
            })
            .expect(500);

        expect(await chatRepo.get(harness.handle, 'Alice', 'c-fail', { isGroup: false })).not.toBeNull();
        expect(await chatRepo.getState(harness.handle, 'Alice', 'c-fail', 'memory', { isGroup: false })).toEqual({ ok: true });
        expect(fs.readFileSync(mediaDisk, 'utf8')).toBe('rb-bytes');
        expect((await getCharacter(owner, 'Alice.png')).chat).toBe('c-fail');
        expect(await worldRepo.get(harness.handle, 'FailLore')).not.toBeNull();
        const trashRoot = resolveUserTrashRoot(owner);
        const remainingTrash = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : [];
        expect(remainingTrash).toEqual([]);
    });

    test('rejects cross-group delete and rename with 404 chat_not_found without mutating target group chat', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        await groupRepo.save(harness.handle, 'group-alpha', {
            id: 'group-alpha',
            name: 'Alpha Group',
            members: ['Alice.png'],
            chats: ['alpha-chat-1'],
            chat_id: 'alpha-chat-1',
        });
        await groupRepo.save(harness.handle, 'group-beta', {
            id: 'group-beta',
            name: 'Beta Group',
            members: ['Bob.png'],
            chats: ['beta-secret-chat'],
            chat_id: 'beta-secret-chat',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'beta-secret-chat',
            makeChatHeader({ characterName: 'unused' }),
            makeMessages('Bob', ['Beta secret message']),
            null,
            { isGroup: true, groupId: 'beta-secret-chat' },
        );

        const delRes = await request(harness.server)
            .post('/api/chats/group/delete-atomic')
            .send({ groupId: 'group-alpha', chatFile: 'beta-secret-chat', undoable: true })
            .expect(404);
        expect(delRes.body.error).toBe('chat_not_found');

        const renameRes = await request(harness.server)
            .post('/api/chats/rename-atomic')
            .send({
                isGroup: true,
                groupId: 'group-alpha',
                oldFileName: 'beta-secret-chat',
                newFileName: 'stolen-chat',
            })
            .expect(404);
        expect(renameRes.body.error).toBe('chat_not_found');

        // Beta's chat and Group A/B records remain completely untouched.
        const betaChat = await chatRepo.get(harness.handle, '', 'beta-secret-chat', { isGroup: true, groupId: 'beta-secret-chat' });
        expect(betaChat).not.toBeNull();
        expect(betaChat.body[0].mes).toBe('Beta secret message');
        expect(await chatRepo.get(harness.handle, '', 'stolen-chat', { isGroup: true, groupId: 'stolen-chat' })).toBeNull();
        expect((await groupRepo.get(harness.handle, 'group-alpha')).chats).toEqual(['alpha-chat-1']);
        expect((await groupRepo.get(harness.handle, 'group-beta')).chats).toEqual(['beta-secret-chat']);
    });

    test('POST /api/chats/delete-atomic supports multiple deleteLorebooks without settings index drift and restores all of them', async () => {
        const chatRepo = getChatRepo();
        const worldRepo = getWorldInfoRepo();
        const settingsRepo = getSettingsRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'multi-world-chat' });
        await worldRepo.save(harness.handle, 'LoreOne', { entries: { 0: { uid: 0, key: ['one'], content: 'Lore 1' } } });
        await worldRepo.save(harness.handle, 'LoreTwo', { entries: { 0: { uid: 0, key: ['two'], content: 'Lore 2' } } });
        await worldRepo.save(harness.handle, 'LoreKeep', { entries: { 0: { uid: 0, key: ['keep'], content: 'Keep' } } });

        await settingsRepo.save(harness.handle, {
            world_info_settings: {
                world_info: {
                    charLore: [{ name: 'Alice', extraBooks: ['LoreOne', 'LoreTwo', 'LoreKeep'] }],
                    globalSelect: ['LoreOne', 'LoreTwo', 'LoreKeep'],
                    pinnedWorlds: ['LoreOne', 'LoreTwo'],
                },
            },
        });
        await chatRepo.save(
            harness.handle,
            'Alice',
            'multi-world-chat',
            makeChatHeader({ characterName: 'Alice', worldInfo: 'LoreOne' }),
            makeMessages('Alice', ['Multi world greeting']),
            null,
            { isGroup: false },
        );

        const delRes = await request(harness.server)
            .post('/api/chats/delete-atomic')
            .set('X-Idempotency-Key', 'multi-lore-del-1')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'multi-world-chat',
                deleteLorebook: 'LoreOne',
                deleteLorebooks: ['LoreOne', 'LoreTwo'],
                undoable: true,
            })
            .expect(200);

        expect(delRes.body.deletedLorebook).toBe('LoreOne');
        expect(delRes.body.deletedLorebooks).toEqual(['LoreOne', 'LoreTwo']);
        expect(await worldRepo.get(harness.handle, 'LoreOne')).toBeNull();
        expect(await worldRepo.get(harness.handle, 'LoreTwo')).toBeNull();
        expect(await worldRepo.get(harness.handle, 'LoreKeep')).not.toBeNull();

        const liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['LoreKeep'] },
        ]);
        expect(liveSettings.world_info_settings.world_info.globalSelect).toEqual(['LoreKeep']);
        expect(liveSettings.world_info_settings.world_info.pinnedWorlds).toEqual([]);

        await request(harness.server)
            .post('/api/trash/restore')
            .set('X-Idempotency-Key', 'multi-lore-restore-1')
            .send({ tokenId: delRes.body.undoToken })
            .expect(200);

        expect(await worldRepo.get(harness.handle, 'LoreOne')).toEqual({
            entries: { 0: { uid: 0, key: ['one'], content: 'Lore 1' } },
        });
        expect(await worldRepo.get(harness.handle, 'LoreTwo')).toEqual({
            entries: { 0: { uid: 0, key: ['two'], content: 'Lore 2' } },
        });
        const restoredSettings = await settingsRepo.get(harness.handle);
        expect(restoredSettings.world_info_settings.world_info.globalSelect).toEqual(['LoreOne', 'LoreTwo', 'LoreKeep']);
        expect(restoredSettings.world_info_settings.world_info.pinnedWorlds).toEqual(['LoreOne', 'LoreTwo']);
        expect(restoredSettings.world_info_settings.world_info.charLore).toEqual([
            { name: 'Alice', extraBooks: ['LoreKeep', 'LoreOne', 'LoreTwo'] },
        ]);
    });
});
