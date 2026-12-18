import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import request from 'supertest';

import { ENDPOINT_HARNESSES, makeEndpointHarness } from './storage/harness/endpoint-harness.js';
import { router as chatsRouter } from '../src/endpoints/chats.js';
import { router as groupsRouter } from '../src/endpoints/groups.js';
import { diskCache } from '../src/characters/cache.js';
import { write as writeCardChunk } from '../src/character-card-parser.js';
import { createIdempotencyMiddleware } from '../src/middleware/idempotency.js';
import { storageErrorHandler } from '../src/middleware/storage-errors.js';
import { getChatRepo, getGroupRepo, getSettingsRepo, setReadOnly } from '../src/storage/index.js';
import { syncWriteGateMiddleware } from '../src/sync/in-progress-gate.js';

const SEED_PNG = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function seedCard(charsDir, avatarFile, { name, chat = '', fav = false } = {}) {
    fs.mkdirSync(charsDir, { recursive: true });
    const data = {
        name,
        description: `Card for ${name}`,
        extensions: { fav },
    };
    const payload = {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name,
        fav,
        description: data.description,
        ...(chat ? { chat } : {}),
        data,
    };
    const filePath = path.join(charsDir, avatarFile);
    fs.writeFileSync(filePath, writeCardChunk(SEED_BUFFER, JSON.stringify(payload)));
    return filePath;
}

function makeChatHeader({ characterName = 'Alice', worldInfo = '', extraMeta = {} } = {}) {
    return {
        user_name: 'User',
        character_name: characterName,
        create_date: '2026-12-17T10:00:00.000Z',
        chat_metadata: {
            ...(worldInfo ? { world_info: worldInfo } : {}),
            ...extraMeta,
        },
    };
}

afterAll(() => {
    diskCache.dispose();
});

describe.each(ENDPOINT_HARNESSES)('atomic chat branch, checkpoint, and solo-to-group conversion on $name', ({ mode }) => {
    let harness;
    let idempotency;

    beforeEach(async () => {
        idempotency = createIdempotencyMiddleware();
        harness = await makeEndpointHarness({
            mode,
            mount: (app) => {
                app.use(syncWriteGateMiddleware());
                app.use(idempotency);
                app.use('/api/chats', chatsRouter);
                app.use('/api/groups', groupsRouter);
                app.use(storageErrorHandler);
            },
        });
    });

    afterEach(() => {
        setReadOnly(false);
        idempotency?.dispose();
        jest.restoreAllMocks();
    });

    test('POST /api/chats/branch (mode=branch) truncates at mesId, applies swipeId, sets fresh integrity & main_chat, excludes __floor_log/__meta sidecars, and updates source extra.branches', async () => {
        const chatRepo = getChatRepo();
        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'main-chat' });

        const header = makeChatHeader({
            characterName: 'Alice',
            worldInfo: 'WorldA',
            extraMeta: { note: 'keep-me' },
        });
        const messages = [
            { name: 'Alice', is_user: false, is_system: false, send_date: '2026-12-17T10:00:01.000Z', mes: 'Greeting' },
            {
                name: 'Alice',
                is_user: false,
                is_system: false,
                send_date: '2026-12-17T10:00:02.000Z',
                mes: 'Swipe Zero',
                swipe_id: 0,
                swipes: ['Swipe Zero', 'Swipe One'],
                swipe_info: [
                    { send_date: '2026-12-17T10:00:02.000Z', gen_started: '2026-12-17T10:00:02.000Z', gen_finished: '2026-12-17T10:00:02.500Z', extra: { token: 'z0' } },
                    { send_date: '2026-12-17T10:00:03.000Z', gen_started: '2026-12-17T10:00:03.000Z', gen_finished: '2026-12-17T10:00:03.500Z', extra: { token: 's1', model: 'm1' } },
                ],
                extra: { token: 'z0', existingFlag: true },
            },
            { name: 'User', is_user: true, is_system: false, send_date: '2026-12-17T10:00:04.000Z', mes: 'Should be truncated' },
        ];
        const savedSource = await chatRepo.save(harness.handle, 'Alice', 'main-chat', header, messages, null, { isGroup: false });

        await chatRepo.setState(harness.handle, 'Alice', 'main-chat', 'variables', { gold: 100 }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'main-chat', 'custom_state', { stage: 2 }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'main-chat', 'memory_graph__floor_log', { version: 1, commits: [{ floor: 0 }] }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'main-chat', 'memory_graph__meta', { schemaVersion: 2, sourceMessageCount: 2 }, { isGroup: false });

        const branchRes = await request(harness.server)
            .post('/api/chats/branch')
            .set('X-Idempotency-Key', 'branch-solo-1')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                sourceChatFile: 'main-chat',
                mesId: 1,
                swipeId: 1,
                targetChatFile: 'main-chat - Branch #1',
                mode: 'branch',
            })
            .expect(200);

        expect(branchRes.body).toEqual({
            ok: true,
            newChatFile: 'main-chat - Branch #1',
            updatedGroup: null,
            sourceIntegrity: expect.stringMatching(UUID_RE),
            sourceMessageExtra: {
                token: 'z0',
                existingFlag: true,
                branches: ['main-chat - Branch #1'],
            },
        });
        expect(branchRes.body.sourceIntegrity).not.toBe(savedSource.integrity);

        // Replay returns identical response without duplicate writes.
        const replayRes = await request(harness.server)
            .post('/api/chats/branch')
            .set('X-Idempotency-Key', 'branch-solo-1')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                sourceChatFile: 'main-chat',
                mesId: 1,
                swipeId: 1,
                targetChatFile: 'main-chat - Branch #1',
                mode: 'branch',
            })
            .expect(200);
        expect(replayRes.body).toEqual(branchRes.body);

        const branched = await chatRepo.get(harness.handle, 'Alice', 'main-chat - Branch #1', { isGroup: false });
        expect(branched).not.toBeNull();
        expect(branched.integrity).toMatch(UUID_RE);
        expect(branched.integrity).not.toBe(savedSource.integrity);
        expect(branched.header.chat_metadata).toMatchObject({
            world_info: 'WorldA',
            note: 'keep-me',
            main_chat: 'main-chat',
            integrity: branched.integrity,
        });
        expect(branched.body).toHaveLength(2);
        expect(branched.body[0]).toEqual(messages[0]);
        expect(branched.body[1]).toEqual({
            name: 'Alice',
            is_user: false,
            is_system: false,
            send_date: '2026-12-17T10:00:03.000Z',
            gen_started: '2026-12-17T10:00:03.000Z',
            gen_finished: '2026-12-17T10:00:03.500Z',
            mes: 'Swipe One',
            swipe_id: 1,
            swipes: ['Swipe Zero', 'Swipe One'],
            swipe_info: messages[1].swipe_info,
            extra: { token: 's1', model: 'm1' },
        });

        const branchNamespaces = await chatRepo.listStateNamespaces(harness.handle, 'Alice', 'main-chat - Branch #1', { isGroup: false });
        expect(branchNamespaces.sort()).toEqual(['custom_state', 'variables']);
        expect(await chatRepo.getState(harness.handle, 'Alice', 'main-chat - Branch #1', 'variables', { isGroup: false })).toEqual({ gold: 100 });
        expect(await chatRepo.getState(harness.handle, 'Alice', 'main-chat - Branch #1', 'custom_state', { isGroup: false })).toEqual({ stage: 2 });
        expect(await chatRepo.getState(harness.handle, 'Alice', 'main-chat - Branch #1', 'memory_graph__floor_log', { isGroup: false })).toBeNull();
        expect(await chatRepo.getState(harness.handle, 'Alice', 'main-chat - Branch #1', 'memory_graph__meta', { isGroup: false })).toBeNull();

        const updatedSource = await chatRepo.get(harness.handle, 'Alice', 'main-chat', { isGroup: false });
        expect(updatedSource.body).toHaveLength(3);
        expect(updatedSource.body[1].mes).toBe('Swipe Zero');
        expect(updatedSource.body[1].extra).toEqual({
            token: 'z0',
            existingFlag: true,
            branches: ['main-chat - Branch #1'],
        });
    });

    test('POST /api/chats/branch (mode=checkpoint) writes bookmark_link and handles group chats atomically', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        const group = {
            id: 'grp-branch-1',
            name: 'Expedition',
            members: ['Alice.png', 'Bob.png'],
            chats: ['grp-chat-main'],
            chat_id: 'grp-chat-main',
        };
        await groupRepo.save(harness.handle, group.id, group);
        await chatRepo.save(
            harness.handle,
            '',
            'grp-chat-main',
            makeChatHeader({ characterName: 'unused' }),
            [
                { name: 'Alice', is_user: false, is_system: false, mes: 'First line' },
                { name: 'Bob', is_user: false, is_system: false, mes: 'Second line', extra: { existing: 1 } },
                { name: 'User', is_user: true, is_system: false, mes: 'Third line' },
            ],
            null,
            { isGroup: true, groupId: 'grp-chat-main' },
        );
        await chatRepo.setState(harness.handle, '', 'grp-chat-main', 'variables', { camp: 'ridge' }, { isGroup: true, groupId: 'grp-chat-main' });
        await chatRepo.setState(harness.handle, '', 'grp-chat-main', 'search_tools__floor_log', { version: 1, commits: [] }, { isGroup: true, groupId: 'grp-chat-main' });
        await chatRepo.setState(harness.handle, '', 'grp-chat-main', 'memory_graph__meta', { schemaVersion: 2 }, { isGroup: true, groupId: 'grp-chat-main' });

        const ckptRes = await request(harness.server)
            .post('/api/chats/branch')
            .set('X-Idempotency-Key', 'branch-group-ckpt-1')
            .send({
                isGroup: true,
                groupId: 'grp-branch-1',
                sourceChatFile: 'grp-chat-main',
                mesId: 1,
                targetChatFile: 'Checkpoint Ridge',
                bookmarkName: 'Checkpoint Ridge',
                mode: 'checkpoint',
            })
            .expect(200);

        expect(ckptRes.body.ok).toBe(true);
        expect(ckptRes.body.newChatFile).toBe('Checkpoint Ridge');
        expect(ckptRes.body.updatedGroup.chats).toEqual(['grp-chat-main', 'Checkpoint Ridge']);
        expect(ckptRes.body.updatedGroup.chat_id).toBe('grp-chat-main');
        expect(ckptRes.body.sourceMessageExtra).toEqual({
            existing: 1,
            bookmark_link: 'Checkpoint Ridge',
        });

        const storedGroup = await groupRepo.get(harness.handle, 'grp-branch-1');
        expect(storedGroup.chats).toEqual(['grp-chat-main', 'Checkpoint Ridge']);

        const ckptChat = await chatRepo.get(harness.handle, '', 'Checkpoint Ridge', { isGroup: true, groupId: 'Checkpoint Ridge' });
        expect(ckptChat.body).toHaveLength(2);
        expect(ckptChat.header.chat_metadata.main_chat).toBe('grp-chat-main');
        expect(await chatRepo.listStateNamespaces(harness.handle, '', 'Checkpoint Ridge', { isGroup: true, groupId: 'Checkpoint Ridge' })).toEqual(['variables']);

        const sourceChatAfter = await chatRepo.get(harness.handle, '', 'grp-chat-main', { isGroup: true, groupId: 'grp-chat-main' });
        expect(ckptRes.body.sourceIntegrity).toBe(sourceChatAfter.integrity);
        expect(sourceChatAfter.body).toHaveLength(3);
        expect(sourceChatAfter.body[1].extra).toEqual({
            existing: 1,
            bookmark_link: 'Checkpoint Ridge',
        });

        // Divergent targetChatFile vs bookmarkName in checkpoint mode must return 400 without side effects.
        const divergentRes = await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: true,
                groupId: 'grp-branch-1',
                sourceChatFile: 'grp-chat-main',
                mesId: 1,
                targetChatFile: 'TargetAlpha',
                bookmarkName: 'BookmarkBeta',
                mode: 'checkpoint',
            })
            .expect(400);
        expect(divergentRes.body.error).toBe('invalid_target');
        expect(await chatRepo.exists(harness.handle, '', 'TargetAlpha', { isGroup: true, groupId: 'TargetAlpha' })).toBe(false);
        expect(await chatRepo.exists(harness.handle, '', 'BookmarkBeta', { isGroup: true, groupId: 'BookmarkBeta' })).toBe(false);

        // Invalid bookmarkName characters/paths rejected cleanly with 400.
        await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: true,
                groupId: 'grp-branch-1',
                sourceChatFile: 'grp-chat-main',
                mesId: 1,
                bookmarkName: 'bad/ckpt',
                mode: 'checkpoint',
            })
            .expect(400);
    });

    test('POST /api/chats/branch validates bounds/swipeId/read-only and rolls back branch chat + sidecars + group edit when source write-back fails', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        await groupRepo.save(harness.handle, 'grp-rb', {
            id: 'grp-rb',
            name: 'Rollback Group',
            members: ['Alice.png'],
            chats: ['grp-src'],
            chat_id: 'grp-src',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'grp-src',
            makeChatHeader({ characterName: 'unused' }),
            [{ name: 'Alice', is_user: false, is_system: false, mes: 'Line 1', swipes: ['Line 1'] }],
            null,
            { isGroup: true, groupId: 'grp-src' },
        );
        await chatRepo.setState(harness.handle, '', 'grp-src', 'variables', { x: 9 }, { isGroup: true, groupId: 'grp-src' });

        await request(harness.server)
            .post('/api/chats/branch')
            .send({ isGroup: true, groupId: 'grp-rb', sourceChatFile: 'grp-src', mesId: 5, targetChatFile: 'OutOfBounds', mode: 'branch' })
            .expect(400);

        await request(harness.server)
            .post('/api/chats/branch')
            .send({ isGroup: true, groupId: 'grp-rb', sourceChatFile: 'grp-src', mesId: 0, swipeId: 1.5, targetChatFile: 'BadSwipe1', mode: 'branch' })
            .expect(400);

        await request(harness.server)
            .post('/api/chats/branch')
            .send({ isGroup: true, groupId: 'grp-rb', sourceChatFile: 'grp-src', mesId: 0, swipeId: 3, targetChatFile: 'BadSwipe2', mode: 'branch' })
            .expect(400);

        // Inject failure on source chat write-back (second save call).
        const origSave = chatRepo.save.bind(chatRepo);
        let saveCount = 0;
        jest.spyOn(chatRepo, 'save').mockImplementation(async (...args) => {
            saveCount += 1;
            if (saveCount === 2) {
                throw new Error('simulated source write-back failure');
            }
            return origSave(...args);
        });

        await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: true,
                groupId: 'grp-rb',
                sourceChatFile: 'grp-src',
                mesId: 0,
                targetChatFile: 'RollbackTarget',
                mode: 'branch',
            })
            .expect(500);

        expect(await chatRepo.get(harness.handle, '', 'RollbackTarget', { isGroup: true, groupId: 'RollbackTarget' })).toBeNull();
        expect(await chatRepo.listStateNamespaces(harness.handle, '', 'RollbackTarget', { isGroup: true, groupId: 'RollbackTarget' })).toEqual([]);
        expect((await groupRepo.get(harness.handle, 'grp-rb')).chats).toEqual(['grp-src']);
        const srcAfter = await chatRepo.get(harness.handle, '', 'grp-src', { isGroup: true, groupId: 'grp-src' });
        expect(srcAfter.body[0].extra).toBeUndefined();

        // Auto-generated branch names increment cleanly when targetChatFile is omitted,
        // and explicit targetChatFile collision returns 409 without touching existing chat.
        jest.restoreAllMocks();
        const auto1 = await request(harness.server)
            .post('/api/chats/branch')
            .send({ isGroup: true, groupId: 'grp-rb', sourceChatFile: 'grp-src', mesId: 0, mode: 'branch' })
            .expect(200);
        expect(auto1.body.newChatFile).toBe('grp-src - Branch #1');

        const auto2 = await request(harness.server)
            .post('/api/chats/branch')
            .send({ isGroup: true, groupId: 'grp-rb', sourceChatFile: 'grp-src', mesId: 0, mode: 'branch' })
            .expect(200);
        expect(auto2.body.newChatFile).toBe('grp-src - Branch #2');

        await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: true,
                groupId: 'grp-rb',
                sourceChatFile: 'grp-src',
                mesId: 0,
                targetChatFile: 'grp-src - Branch #1',
                mode: 'branch',
            })
            .expect(409);

        setReadOnly(true);
        const roRes = await request(harness.server)
            .post('/api/chats/branch')
            .send({ isGroup: true, groupId: 'grp-rb', sourceChatFile: 'grp-src', mesId: 0, targetChatFile: 'ReadOnlyBranch', mode: 'branch' })
            .expect(503);
        expect(roRes.body.error).toBe('storage_read_only');
    });

    test('POST /api/chats/branch backfills missing swipe_info on swipeId selection and honors copySidecars modes', async () => {
        const chatRepo = getChatRepo();
        await chatRepo.save(
            harness.handle,
            'Alice',
            'swipe-src',
            makeChatHeader({ characterName: 'Alice' }),
            [
                {
                    name: 'Alice',
                    is_user: false,
                    is_system: false,
                    send_date: '2026-12-17T11:00:00.000Z',
                    mes: 'Zero',
                    swipe_id: 0,
                    swipes: ['Zero', 'One'],
                },
            ],
            null,
            { isGroup: false },
        );
        await chatRepo.setState(harness.handle, 'Alice', 'swipe-src', 'variables', { v: 1 }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'swipe-src', 'memory_graph__floor_log', { version: 1, commits: [] }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'swipe-src', 'memory_graph__meta', { schemaVersion: 2 }, { isGroup: false });

        await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                sourceChatFile: 'swipe-src',
                mesId: 0,
                swipeId: 1,
                targetChatFile: 'swipe-none-sidecars',
                copySidecars: { mode: 'none' },
                mode: 'branch',
            })
            .expect(200);

        const noneBranched = await chatRepo.get(harness.handle, 'Alice', 'swipe-none-sidecars', { isGroup: false });
        expect(noneBranched.body[0]).toEqual({
            name: 'Alice',
            is_user: false,
            is_system: false,
            send_date: '2026-12-17T11:00:00.000Z',
            mes: 'One',
            swipe_id: 1,
            swipes: ['Zero', 'One'],
            swipe_info: [
                { send_date: '2026-12-17T11:00:00.000Z', extra: {} },
                { send_date: '2026-12-17T11:00:00.000Z', extra: {} },
            ],
            extra: {},
        });
        expect(await chatRepo.listStateNamespaces(harness.handle, 'Alice', 'swipe-none-sidecars', { isGroup: false })).toEqual([]);

        await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: false,
                avatarUrl: 'Alice.png',
                sourceChatFile: 'swipe-src',
                mesId: 0,
                targetChatFile: 'swipe-all-sidecars',
                copySidecars: { mode: 'all' },
                mode: 'branch',
            })
            .expect(200);
        expect((await chatRepo.listStateNamespaces(harness.handle, 'Alice', 'swipe-all-sidecars', { isGroup: false })).sort()).toEqual([
            'memory_graph__floor_log',
            'memory_graph__meta',
            'variables',
        ]);
    });

    test('POST /api/chats/convert-to-group creates UUID group, converts solo messages, copies plain + __floor_log sidecars excluding __meta, copies tag_map, and rolls back on failure', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();
        const settingsRepo = getSettingsRepo();

        seedCard(harness.dirs.characters, 'Alice.png', { name: 'Alice', chat: 'solo-1', fav: true });
        await settingsRepo.save(harness.handle, {
            tag_map: {
                'Alice.png': ['tag-1', 'tag-2'],
            },
        });

        const sourceMessages = [
            { name: 'Alice', is_user: false, is_system: false, mes: 'Solo greeting' },
            { name: 'User', is_user: true, is_system: false, mes: 'Hi Alice' },
            { name: 'System', is_user: false, is_system: true, mes: 'System note' },
            { name: 'Narrator', is_user: false, is_system: false, mes: 'Narrator line', extra: { type: 'narrator' } },
            { name: 'Guest', is_user: false, is_system: false, mes: 'Already forced', force_avatar: '/custom.png' },
            { name: 'Alice', is_user: false, is_system: false, mes: 'Solo reply', extra: { tone: 'warm' } },
        ];
        await chatRepo.save(
            harness.handle,
            'Alice',
            'solo-1',
            makeChatHeader({ characterName: 'Alice', extraMeta: { main_chat: 'parent-x', world_info: 'LoreX' } }),
            sourceMessages,
            null,
            { isGroup: false },
        );
        await chatRepo.setState(harness.handle, 'Alice', 'solo-1', 'variables', { affinity: 12 }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'solo-1', 'memory_graph__floor_log', { version: 1, commits: [{ floor: 0, swipeId: 0, patches: [{ op: 'add', path: '/a', value: 1 }] }] }, { isGroup: false });
        await chatRepo.setState(harness.handle, 'Alice', 'solo-1', 'memory_graph__meta', { schemaVersion: 2, vectorIndexState: { nodeToHash: { n1: 'h1' } } }, { isGroup: false });

        const convertRes = await request(harness.server)
            .post('/api/chats/convert-to-group')
            .set('X-Idempotency-Key', 'convert-1')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'solo-1',
                groupName: 'Group: Alice',
                members: ['Alice.png'],
            })
            .expect(200);

        expect(convertRes.body.ok).toBe(true);
        const { group, chatId, settingsDelta } = convertRes.body;
        expect(group.id).toMatch(UUID_RE);
        expect(group.name).toBe('Group: Alice');
        expect(group.members).toEqual(['Alice.png']);
        expect(group.fav).toBe(true);
        expect(group.chat_id).toBe(chatId);
        expect(group.chats).toEqual([chatId]);
        expect(group.avatar_url).toBe('/thumbnail?type=avatar&file=Alice.png');

        expect(settingsDelta).toEqual({
            operations: [
                { op: 'add', path: `/tag_map/${group.id}`, value: ['tag-1', 'tag-2'] },
            ],
        });

        // Idempotent replay returns exact same response.
        const replayRes = await request(harness.server)
            .post('/api/chats/convert-to-group')
            .set('X-Idempotency-Key', 'convert-1')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'solo-1',
                groupName: 'Group: Alice',
                members: ['Alice.png'],
            })
            .expect(200);
        expect(replayRes.body).toEqual(convertRes.body);

        const storedGroup = await groupRepo.get(harness.handle, group.id);
        expect(storedGroup).toMatchObject({ id: group.id, name: 'Group: Alice', chat_id: chatId, chats: [chatId] });

        const groupChat = await chatRepo.get(harness.handle, '', chatId, { isGroup: true, groupId: chatId });
        expect(groupChat).not.toBeNull();
        expect(groupChat.header.chat_metadata.main_chat).toBeUndefined();
        expect(groupChat.header.chat_metadata.world_info).toBe('LoreX');
        expect(groupChat.body).toHaveLength(6);

        // Converted solo assistant messages (0 and 5).
        expect(groupChat.body[0]).toMatchObject({
            name: 'Alice',
            original_avatar: 'Alice.png',
            force_avatar: '/thumbnail?type=avatar&file=Alice.png',
            mes: 'Solo greeting',
        });
        expect(typeof groupChat.body[0].extra.gen_id).toBe('number');
        expect(groupChat.body[5]).toMatchObject({
            name: 'Alice',
            original_avatar: 'Alice.png',
            force_avatar: '/thumbnail?type=avatar&file=Alice.png',
            mes: 'Solo reply',
        });
        expect(groupChat.body[5].extra.tone).toBe('warm');
        expect(groupChat.body[5].extra.gen_id).toBe(groupChat.body[0].extra.gen_id + 5);

        // Skipped messages remain untouched.
        expect(groupChat.body[1].force_avatar).toBeUndefined();
        expect(groupChat.body[2].force_avatar).toBeUndefined();
        expect(groupChat.body[3].force_avatar).toBeUndefined();
        expect(groupChat.body[4].force_avatar).toBe('/custom.png');
        expect(groupChat.body[4].original_avatar).toBeUndefined();

        // Plain sidecars AND __floor_log copied; __meta excluded.
        const copiedNamespaces = await chatRepo.listStateNamespaces(harness.handle, '', chatId, { isGroup: true, groupId: chatId });
        expect(copiedNamespaces.sort()).toEqual(['memory_graph__floor_log', 'variables']);
        expect(await chatRepo.getState(harness.handle, '', chatId, 'memory_graph__meta', { isGroup: true, groupId: chatId })).toBeNull();

        const liveSettings = await settingsRepo.get(harness.handle);
        expect(liveSettings.tag_map[group.id]).toEqual(['tag-1', 'tag-2']);
        expect(liveSettings.tag_map['Alice.png']).toEqual(['tag-1', 'tag-2']);

        // Rollback when chat save fails: group and tag_map entry must be rolled back.
        jest.spyOn(chatRepo, 'save').mockRejectedValueOnce(new Error('simulated group chat save failure'));
        await request(harness.server)
            .post('/api/chats/convert-to-group')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'solo-1',
                groupName: 'Group: Should Rollback',
                members: ['Alice.png'],
            })
            .expect(500);

        const allGroupsAfterFail = await groupRepo.list(harness.handle);
        expect(allGroupsAfterFail.map((g) => g.key.id)).toEqual([group.id]);
        const settingsAfterFail = await settingsRepo.get(harness.handle);
        expect(Object.keys(settingsAfterFail.tag_map).sort()).toEqual(['Alice.png', group.id].sort());

        // Rollback when sidecar copy (setState) fails: group chat + partial sidecars + group + tag_map all roll back.
        jest.spyOn(chatRepo, 'setState').mockRejectedValueOnce(new Error('simulated sidecar copy failure'));
        await request(harness.server)
            .post('/api/chats/convert-to-group')
            .send({
                avatarUrl: 'Alice.png',
                chatFile: 'solo-1',
                groupName: 'Group: Sidecar Fail Rollback',
                members: ['Alice.png'],
            })
            .expect(500);

        expect((await groupRepo.list(harness.handle)).map((g) => g.key.id)).toEqual([group.id]);
        expect((await chatRepo.listAllGroupChats(harness.handle)).map((e) => e.key.name)).toEqual([chatId]);
        const settingsAfterSidecarFail = await settingsRepo.get(harness.handle);
        expect(Object.keys(settingsAfterSidecarFail.tag_map).sort()).toEqual(['Alice.png', group.id].sort());

        jest.restoreAllMocks();
        setReadOnly(true);
        const roConvertRes = await request(harness.server)
            .post('/api/chats/convert-to-group')
            .send({ avatarUrl: 'Alice.png', chatFile: 'solo-1', groupName: 'ReadOnly', members: ['Alice.png'] })
            .expect(503);
        expect(roConvertRes.body.error).toBe('storage_read_only');
    });

    test('POST /api/groups/create generates collision-safe UUID ids under concurrent requests', async () => {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1734432000000);
        try {
            const [resA, resB] = await Promise.all([
                request(harness.server).post('/api/groups/create').send({ name: 'Alpha' }),
                request(harness.server).post('/api/groups/create').send({ name: 'Beta' }),
            ]);
            expect(resA.status).toBe(200);
            expect(resB.status).toBe(200);
            expect(resA.body.id).toMatch(UUID_RE);
            expect(resB.body.id).toMatch(UUID_RE);
            expect(resA.body.id).not.toBe(resB.body.id);

            const allGroups = await getGroupRepo().list(harness.handle);
            expect(allGroups.map((g) => g.key.id).sort()).toEqual([resA.body.id, resB.body.id].sort());
        } finally {
            nowSpy.mockRestore();
        }
    });

    test('rejects cross-group branch with 404 chat_not_found without reading or mutating another group chat', async () => {
        const chatRepo = getChatRepo();
        const groupRepo = getGroupRepo();

        await groupRepo.save(harness.handle, 'grp-attacker', {
            id: 'grp-attacker',
            name: 'Attacker Group',
            members: ['Alice.png'],
            chats: ['attacker-chat'],
            chat_id: 'attacker-chat',
        });
        await groupRepo.save(harness.handle, 'grp-victim', {
            id: 'grp-victim',
            name: 'Victim Group',
            members: ['Bob.png'],
            chats: ['victim-chat'],
            chat_id: 'victim-chat',
        });
        await chatRepo.save(
            harness.handle,
            '',
            'victim-chat',
            makeChatHeader({ characterName: 'unused' }),
            [{ name: 'Bob', is_user: false, is_system: false, mes: 'Victim secret' }],
            null,
            { isGroup: true, groupId: 'victim-chat' },
        );

        const branchRes = await request(harness.server)
            .post('/api/chats/branch')
            .send({
                isGroup: true,
                groupId: 'grp-attacker',
                sourceChatFile: 'victim-chat',
                mesId: 0,
                targetChatFile: 'leaked-branch',
                mode: 'branch',
            })
            .expect(404);
        expect(branchRes.body.error).toBe('chat_not_found');

        expect(await chatRepo.get(harness.handle, '', 'leaked-branch', { isGroup: true, groupId: 'leaked-branch' })).toBeNull();
        expect((await groupRepo.get(harness.handle, 'grp-attacker')).chats).toEqual(['attacker-chat']);
        const victimChat = await chatRepo.get(harness.handle, '', 'victim-chat', { isGroup: true, groupId: 'victim-chat' });
        expect(victimChat.body[0].extra?.branches).toBeUndefined();
    });
});
