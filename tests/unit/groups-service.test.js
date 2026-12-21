import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { testWithResources } from '../harness/jest.js';
import { makeEndpointHarness } from '../storage/harness/endpoint-harness.js';
import { write as writeCardChunk } from '../../src/character-card-parser.js';
import { diskCache } from '../../src/characters/cache.js';
import { readCharacterChatPointer } from '../../src/characters/chat-pointer.js';
import { ensureRecentChatIndex, getReadyRecentChatIndexEntry } from '../../src/chats/recent-index.js';
import { router as chatsRouter } from '../../src/endpoints/chats.js';
import * as groupsEndpoint from '../../src/endpoints/groups.js';
import { getChatRepo, getGroupRepo, setReadOnly } from '../../src/storage/index.js';
import { setDirtyListener } from '../../src/sync/in-progress-gate.js';
import {
    GroupDomainError,
    GroupNotFoundError,
    GroupValidationError,
} from '../../src/groups/errors.js';
import {
    convertSoloChatToGroup,
    createGroup,
    deleteGroup,
    deleteGroupAtomic,
    editGroup,
    getGroup,
    getGroupsSnapshot,
    importGroupChat,
    listGroupChats,
    listGroups,
    saveGroupChatAndRegister,
} from '../../src/groups/service.js';

const SEED_PNG = fileURLToPath(new URL('../../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function seedCard(charsDir, avatarFile, { name, chat = '' } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        chat,
        description: `Card for ${name}`,
        data: { name, description: `Card for ${name}`, extensions: {} },
    };
    const cardPath = path.join(charsDir, avatarFile);
    fs.writeFileSync(cardPath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return cardPath;
}

const GROUP_JSONL = [
    JSON.stringify({ user_name: 'tester', character_name: '', chat_metadata: {} }),
    JSON.stringify({ name: 'User', is_user: true, mes: 'hello group' }),
].join('\n');

function ownerOf(harness) {
    return {
        handle: harness.handle,
        directories: harness.dirs,
    };
}

afterAll(() => {
    diskCache.dispose();
});

describe('groups domain service', () => {
    afterEach(() => {
        setReadOnly(false);
        setDirtyListener(null);
        jest.restoreAllMocks();
    });

    test('exports typed error hierarchy, cohesive chat helpers, and legacy endpoint re-exports', () => {
        expect(new GroupValidationError('bad')).toBeInstanceOf(GroupDomainError);
        expect(new GroupNotFoundError('missing')).toBeInstanceOf(GroupDomainError);
        expect(typeof deleteGroupAtomic).toBe('function');
        expect(typeof listGroupChats).toBe('function');
        expect(typeof convertSoloChatToGroup).toBe('function');
        expect(typeof groupsEndpoint.getGroupsSnapshot).toBe('function');
        expect(typeof groupsEndpoint.migrateGroupChatsMetadataFormat).toBe('function');
    });

    testWithResources('deleteGroup invalidates recentChatIndex when deleting member chats', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);

        const group = await createGroup(owner, { name: 'Room A', members: [] });
        await getChatRepo().save(h.handle, '', group.chat_id, { chat_metadata: {} }, [{ name: 'User', mes: 'hi' }], null, {
            isGroup: true,
            groupId: group.chat_id,
        });
        await ensureRecentChatIndex(owner);
        const expectedPath = path.join(h.dirs.groupChats, `${group.chat_id}.jsonl`);
        expect(await getReadyRecentChatIndexEntry(owner, expectedPath)).not.toBeNull();

        await deleteGroup(owner, group.id);
        expect(await getGroup(owner, group.id)).toBeNull();
        expect(await getReadyRecentChatIndexEntry(owner, expectedPath)).toBeNull();
    });

    testWithResources('importGroupChat registers chat atomically and rolls back chat if GroupRepo.save fails', async (scope) => {
        const h = await makeEndpointHarness({ scope, mode: 'sqlite', mount: () => {} });
        const owner = ownerOf(h);
        const groupRepo = getGroupRepo();
        const chatRepo = getChatRepo();

        const group = await createGroup(owner, { name: 'Import Target', members: [] });
        const imported = await importGroupChat(owner, { rawData: GROUP_JSONL, groupId: group.id });
        expect(typeof imported.chatName).toBe('string');
        expect(imported.group.chats).toContain(imported.chatName);
        expect((await getGroup(owner, group.id)).chats).toContain(imported.chatName);
        expect(await chatRepo.get(h.handle, '', imported.chatName, { isGroup: true, groupId: imported.chatName })).not.toBeNull();

        // Simulate GroupRepo.save failure — newly created chat must be rolled back.
        const beforeChats = await chatRepo.listAllGroupChats(h.handle);
        const saveSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('group_save_boom'));
        await expect(importGroupChat(owner, { rawData: GROUP_JSONL, groupId: group.id })).rejects.toThrow('group_save_boom');
        saveSpy.mockRestore();

        const afterChats = await chatRepo.listAllGroupChats(h.handle);
        expect(afterChats).toHaveLength(beforeChats.length);
    });

    testWithResources('POST /api/chats/group/import registers chat atomically when group_id is provided', async (scope) => {
        let uploadPayload = null;
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => {
                app.use('/api/chats/group/import', (req, _res, next) => {
                    const { destination, filename, content } = uploadPayload;
                    fs.mkdirSync(destination, { recursive: true });
                    fs.writeFileSync(path.join(destination, filename), content);
                    req.file = { destination, filename };
                    next();
                });
                app.use('/api/chats', chatsRouter);
            },
        });
        const owner = ownerOf(h);
        const group = await createGroup(owner, { name: 'HTTP Import Target', members: [] });

        uploadPayload = {
            destination: path.join(os.tmpdir(), `grp-import-atomic-${Date.now()}`),
            filename: 'upload.jsonl',
            content: GROUP_JSONL,
        };
        const res = await request(h.server)
            .post('/api/chats/group/import')
            .send({ group_id: group.id })
            .expect(200);

        expect(typeof res.body.res).toBe('string');
        expect(res.body.group.chats).toContain(res.body.res);
        expect((await getGroup(owner, group.id)).chats).toContain(res.body.res);
        fs.rmSync(uploadPayload.destination, { recursive: true, force: true });
    });

    testWithResources('saveGroupChatAndRegister and POST /api/chats/group/save register atomically and roll back new chat on failure', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/chats', chatsRouter); },
        });
        const owner = ownerOf(h);
        const groupRepo = getGroupRepo();
        const chatRepo = getChatRepo();

        const group = await createGroup(owner, { name: 'Bookmark Target', members: [] });
        const saved = await saveGroupChatAndRegister(owner, {
            id: 'bookmark-one',
            chatData: [{ chat_metadata: {} }, { name: 'User', mes: 'saved atomically' }],
            registerGroupId: group.id,
        });
        expect(saved.ok).toBe(true);
        expect(saved.group.chats).toContain('bookmark-one');
        expect((await getGroup(owner, group.id)).chats).toContain('bookmark-one');

        // Rollback removes newly created chat when GroupRepo.save fails.
        const saveSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('bookmark_group_boom'));
        await expect(saveGroupChatAndRegister(owner, {
            id: 'bookmark-rollback',
            chatData: [{ chat_metadata: {} }, { name: 'User', mes: 'should disappear' }],
            registerGroupId: group.id,
        })).rejects.toThrow('bookmark_group_boom');
        saveSpy.mockRestore();
        expect(await chatRepo.get(h.handle, '', 'bookmark-rollback', { isGroup: true, groupId: 'bookmark-rollback' })).toBeNull();

        // Rollback must NOT delete a pre-existing chat if GroupRepo.save fails.
        const preExisting = await chatRepo.save(h.handle, '', 'bookmark-existing', { chat_metadata: {} }, [{ name: 'User', mes: 'pre-existing' }], null, {
            isGroup: true,
            groupId: 'bookmark-existing',
        });
        const existingSaveSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('existing_group_boom'));
        await expect(saveGroupChatAndRegister(owner, {
            id: 'bookmark-existing',
            chatData: [{ chat_metadata: { integrity: preExisting.integrity } }, { name: 'User', mes: 'updated' }],
            registerGroupId: group.id,
        })).rejects.toThrow('existing_group_boom');
        existingSaveSpy.mockRestore();
        expect(await chatRepo.get(h.handle, '', 'bookmark-existing', { isGroup: true, groupId: 'bookmark-existing' })).not.toBeNull();

        // HTTP endpoint supports register_group_id.
        const httpRes = await request(h.server)
            .post('/api/chats/group/save')
            .send({
                id: 'bookmark-http',
                register_group_id: group.id,
                chat: [{ chat_metadata: {} }, { name: 'User', mes: 'via http' }],
            })
            .expect(200);
        expect(httpRes.body.ok).toBe(true);
        expect(httpRes.body.group.chats).toContain('bookmark-http');
        expect((await getGroup(owner, group.id)).chats).toContain('bookmark-http');

        // List/edit/snapshot sanity check.
        await editGroup(owner, { ...httpRes.body.group, name: 'Renamed Target' });
        expect((await listGroups(owner)).find(g => g.id === group.id)?.name).toBe('Renamed Target');
        expect((await getGroupsSnapshot(owner)).find(g => g.id === group.id)?.name).toBe('Renamed Target');
    });

    testWithResources('saveGroupChatAndRegister normalizes .jsonl-suffixed ids consistently across save, registration, and rollback', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/chats', chatsRouter); },
        });
        const owner = ownerOf(h);
        const groupRepo = getGroupRepo();
        const chatRepo = getChatRepo();

        const group = await createGroup(owner, { name: 'Suffix Target', members: [] });

        // (a) Registers bare name without .jsonl via service and HTTP.
        const saved = await saveGroupChatAndRegister(owner, {
            id: 'bookmark-suffix.jsonl',
            chatData: [{ chat_metadata: {} }, { name: 'User', mes: 'initial' }],
            registerGroupId: group.id,
        });
        expect(saved.group.chats).toContain('bookmark-suffix');
        expect(saved.group.chats).not.toContain('bookmark-suffix.jsonl');
        expect(await chatRepo.get(h.handle, '', 'bookmark-suffix', { isGroup: true, groupId: 'bookmark-suffix' })).not.toBeNull();

        const httpRes = await request(h.server)
            .post('/api/chats/group/save')
            .send({
                id: 'bookmark-http-suffix.jsonl',
                register_group_id: group.id,
                chat: [{ chat_metadata: {} }, { name: 'User', mes: 'via http suffix' }],
            })
            .expect(200);
        expect(httpRes.body.group.chats).toContain('bookmark-http-suffix');
        expect(httpRes.body.group.chats).not.toContain('bookmark-http-suffix.jsonl');

        // (b) Rollback on GroupRepo.save failure deletes the newly created bare-named chat.
        const rollbackSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('suffix_group_boom'));
        await expect(saveGroupChatAndRegister(owner, {
            id: 'bookmark-suffix-new.jsonl',
            chatData: [{ chat_metadata: {} }, { name: 'User', mes: 'rollback me' }],
            registerGroupId: group.id,
        })).rejects.toThrow('suffix_group_boom');
        rollbackSpy.mockRestore();
        expect(await chatRepo.get(h.handle, '', 'bookmark-suffix-new', { isGroup: true, groupId: 'bookmark-suffix-new' })).toBeNull();

        // (c) Pre-existing bare-named chat updated via .jsonl-suffixed id is preserved if GroupRepo.save fails.
        const suffixExisting = await chatRepo.save(h.handle, '', 'bookmark-suffix-existing', { chat_metadata: {} }, [{ name: 'User', mes: 'keep me' }], null, {
            isGroup: true,
            groupId: 'bookmark-suffix-existing',
        });
        const existingSpy = jest.spyOn(groupRepo, 'save').mockRejectedValueOnce(new Error('suffix_existing_boom'));
        await expect(saveGroupChatAndRegister(owner, {
            id: 'bookmark-suffix-existing.jsonl',
            chatData: [{ chat_metadata: { integrity: suffixExisting.integrity } }, { name: 'User', mes: 'updated' }],
            registerGroupId: group.id,
        })).rejects.toThrow('suffix_existing_boom');
        existingSpy.mockRestore();
        expect(await chatRepo.get(h.handle, '', 'bookmark-suffix-existing', { isGroup: true, groupId: 'bookmark-suffix-existing' })).not.toBeNull();
    });

    testWithResources('POST /api/chats/rename-character updates character chat pointer inside chats/service.js', async (scope) => {
        const h = await makeEndpointHarness({
            scope,
            mode: 'sqlite',
            mount: (app) => { app.use('/api/chats', chatsRouter); },
        });
        const owner = ownerOf(h);
        seedCard(h.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'Alice - chat1' });
        await getChatRepo().save(
            h.handle,
            'Alice',
            'Alice - chat1',
            { chat_metadata: {} },
            [{ name: 'Alice', is_user: false, mes: 'hi' }],
            null,
            { isGroup: false },
        );

        const res = await request(h.server)
            .post('/api/chats/rename-character')
            .send({
                avatar_url: 'Alice.png',
                new_name: 'Alicia',
                previous_display_name: 'Alice',
                rename_chat_files: true,
                active_chat: 'Alice - chat1',
            })
            .expect(200);

        expect(res.body.renamedActiveChat).toBe('Alicia - chat1');
        const ptr = await readCharacterChatPointer(owner, 'Alice.png');
        expect(ptr.chat).toBe('Alicia - chat1');
    });
});
