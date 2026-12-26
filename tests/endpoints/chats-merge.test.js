import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { flushChatBackups } from '../../src/chats/backups.js';
import { router } from '../../src/endpoints/chats.js';
import { getChatRepo, getGroupRepo, initStorage, setReadOnly } from '../../src/storage/index.js';

const HANDLE = 'default-user';

let tmpDir;
let dirs;
let app;

beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-chats-merge-'));
    dirs = {
        root: tmpDir,
        chats: path.join(tmpDir, 'chats'),
        groupChats: path.join(tmpDir, 'group chats'),
        groups: path.join(tmpDir, 'groups'),
        backups: path.join(tmpDir, 'backups'),
    };
    for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    setReadOnly(false);
    await initStorage({
        mode: 'fs',
        directoriesByHandle: (h) => {
            if (h !== HANDLE) throw new Error(`unexpected handle: ${h}`);
            return dirs;
        },
    });

    const repo = getChatRepo();
    await repo.save(
        HANDLE,
        'Aqua',
        'chatA',
        { user_name: 'U', character_name: 'Aqua', create_date: '2026-01-01 00:00:00', chat_metadata: { tainted: false, main_chat: 'somewhere', branches: ['x'] } },
        [{ name: 'U', mes: 'a1' }, { name: 'Aqua', mes: 'a2' }],
        null,
    );
    await repo.save(
        HANDLE,
        'Aqua',
        'chatB',
        { user_name: 'U', character_name: 'Aqua', create_date: '2026-01-02 00:00:00', chat_metadata: { tainted: false } },
        [{ name: 'U', mes: 'b1' }, { name: 'Aqua', mes: 'b2' }, { name: 'U', mes: 'b3' }],
        null,
    );

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: HANDLE },
            directories: dirs,
        };
        next();
    });
    app.use('/api/chats', router);
});

afterEach(() => {
    setReadOnly(false);
    if (dirs?.backups) {
        flushChatBackups(dirs.backups);
    }
    if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = null;
    }
    dirs = null;
});

describe('POST /api/chats/merge', () => {
    test('concatenates two chats in order, resets cross-chat metadata refs', async () => {
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [{ source: 'chatA' }, { source: 'chatB' }],
            target_name: 'merged-1',
        });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.new_chat.file_name).toBe('merged-1');
        const newChat = await getChatRepo().get(HANDLE, 'Aqua', 'merged-1');
        expect(newChat.body.map(m => m.mes)).toEqual(['a1', 'a2', 'b1', 'b2', 'b3']);
        expect(newChat.header.character_name).toBe('Aqua');
        expect(newChat.header.chat_metadata.main_chat).toBeUndefined();
        expect(newChat.header.chat_metadata.branches).toEqual([]);
        expect(typeof newChat.header.chat_metadata.integrity).toBe('string');
        expect(newChat.header.chat_metadata.integrity.length).toBeGreaterThan(0);
    });

    test('applies per-segment range', async () => {
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [
                { source: 'chatA', range: [1, 2] },
                { source: 'chatB', range: [0, 2] },
            ],
            target_name: 'merged-trim',
        });
        expect(res.status).toBe(200);
        const newChat = await getChatRepo().get(HANDLE, 'Aqua', 'merged-trim');
        expect(newChat.body.map(m => m.mes)).toEqual(['a2', 'b1', 'b2']);
    });

    test('same source twice keeps both slices', async () => {
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [
                { source: 'chatA', range: [0, 1] },
                { source: 'chatA', range: [1, 2] },
            ],
            target_name: 'merged-dup',
        });
        expect(res.status).toBe(200);
        const newChat = await getChatRepo().get(HANDLE, 'Aqua', 'merged-dup');
        expect(newChat.body.map(m => m.mes)).toEqual(['a1', 'a2']);
    });

    test('name conflict appends (2)', async () => {
        await getChatRepo().save(
            HANDLE,
            'Aqua',
            'merged-1',
            { user_name: 'U', character_name: 'Aqua', create_date: '', chat_metadata: {} },
            [],
            null,
        );
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [{ source: 'chatA' }],
            target_name: 'merged-1',
        });
        expect(res.status).toBe(200);
        expect(res.body.new_chat.file_name).toBe('merged-1 (2)');
        expect(await getChatRepo().exists(HANDLE, 'Aqua', 'merged-1 (2)')).toBe(true);
    });

    test('missing source returns 404, no writes', async () => {
        const aquaDir = path.join(dirs.chats, 'Aqua');
        const before = fs.readdirSync(aquaDir).sort();
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [{ source: 'chatA' }, { source: 'nope' }],
            target_name: 'merged-x',
        });
        expect(res.status).toBe(404);
        expect(fs.readdirSync(aquaDir).sort()).toEqual(before);
    });

    test('out-of-range range returns 400', async () => {
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [{ source: 'chatA', range: [0, 99] }],
            target_name: 'merged-bad',
        });
        expect(res.status).toBe(400);
    });

    test('empty effective body (from==to on every segment) returns 400', async () => {
        const res = await request(app).post('/api/chats/merge').send({
            avatar_url: 'Aqua.png',
            segments: [{ source: 'chatA', range: [1, 1] }],
            target_name: 'merged-empty',
        });
        expect(res.status).toBe(400);
    });
});

describe('POST /api/chats/split', () => {
    beforeEach(async () => {
        await getChatRepo().save(
            HANDLE,
            'Aqua',
            'splitSrc',
            { user_name: 'U', character_name: 'Aqua', create_date: '2026-01-01 00:00:00', chat_metadata: { tainted: false, main_chat: 'somewhere', branches: ['x'] } },
            [
                { name: 'U', mes: 'm0' },
                { name: 'Aqua', mes: 'm1' },
                { name: 'U', mes: 'm2' },
                { name: 'Aqua', mes: 'm3' },
                { name: 'U', mes: 'm4' },
            ],
            null,
        );
    });

    test('splits at points [2] into two parts and defaults target_names when omitted', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
            target_names: ['part1', 'part2'],
        });
        expect(res.status).toBe(200);
        expect(res.body.new_chats.map(c => c.file_name)).toEqual(['part1', 'part2']);
        const part1 = await getChatRepo().get(HANDLE, 'Aqua', 'part1');
        const part2 = await getChatRepo().get(HANDLE, 'Aqua', 'part2');
        expect(part1.body.map(m => m.mes)).toEqual(['m0', 'm1']);
        expect(part2.body.map(m => m.mes)).toEqual(['m2', 'm3', 'm4']);
        expect(typeof part1.header.chat_metadata.integrity).toBe('string');
        expect(typeof part2.header.chat_metadata.integrity).toBe('string');

        const conflictRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
            target_names: ['part1', 'part3'],
        });
        expect(conflictRes.status).toBe(200);
        expect(conflictRes.body.new_chats.map(c => c.file_name)).toEqual(['part1 (2)', 'part3']);

        const defaultNamesRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
        });
        expect(defaultNamesRes.status).toBe(200);
        expect(defaultNamesRes.body.new_chats.map(c => c.file_name)).toEqual(['splitSrc part 1', 'splitSrc part 2']);
    });

    test('rejects invalid split_points and mismatched target_names with 400', async () => {
        for (const payload of [
            { split_points: [3, 2], target_names: ['a', 'b', 'c'] },
            { split_points: [0], target_names: ['a', 'b'] },
            { split_points: [5], target_names: ['a', 'b'] },
            { split_points: [2], target_names: ['a'] },
        ]) {
            const res = await request(app).post('/api/chats/split').send({
                avatar_url: 'Aqua.png',
                source_file_name: 'splitSrc',
                ...payload,
            });
            expect(res.status).toBe(400);
        }
    });

    test('preserves 400, 409, 503 read-only, and 500 partial_writes status codes', async () => {
        const invalidRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
            target_names: ['///', 'part2'],
        });
        expect(invalidRes.status).toBe(400);
        expect(invalidRes.body).toEqual({ ok: false, error: 'target_name_invalid' });

        const nearLimitBase = 'f'.repeat(235);
        await getChatRepo().save(HANDLE, 'Aqua', nearLimitBase, { chat_metadata: {} }, [], null);
        const exhaustedRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
            target_names: [nearLimitBase, 'part2'],
        });
        expect(exhaustedRes.status).toBe(409);
        expect(exhaustedRes.body).toEqual({ ok: false, error: 'target_name_exhausted' });

        setReadOnly(true);
        const readOnlyRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
            target_names: ['ro1', 'ro2'],
        });
        setReadOnly(false);
        expect(readOnlyRes.status).toBe(503);
        expect(readOnlyRes.body).toEqual({ error: 'storage_read_only', message: 'storage is read-only: a migration is in progress' });

        const partialRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'splitSrc',
            split_points: [2],
            target_names: ['written1', nearLimitBase],
        });
        expect(partialRes.status).toBe(500);
        expect(partialRes.body).toMatchObject({ ok: false, partial_writes: ['written1'] });
    });
});

describe('POST /api/chats/group/merge and /api/chats/group/split', () => {
    beforeEach(async () => {
        const chatRepo = getChatRepo();
        await chatRepo.save(
            HANDLE,
            '',
            'groupChatA',
            { user_name: 'U', character_name: '', create_date: '2026-01-01 00:00:00', chat_metadata: { tainted: false } },
            [{ name: 'U', mes: 'gA1' }, { name: 'Bot', mes: 'gA2' }],
            null,
            { isGroup: true, groupId: 'groupChatA' },
        );
        await chatRepo.save(
            HANDLE,
            '',
            'groupChatB',
            { user_name: 'U', character_name: '', create_date: '2026-01-02 00:00:00', chat_metadata: { tainted: false } },
            [{ name: 'U', mes: 'gB1' }],
            null,
            { isGroup: true, groupId: 'groupChatB' },
        );
        await getGroupRepo().save(HANDLE, 'group-1', {
            id: 'group-1',
            name: 'Test Group',
            members: ['a.png', 'b.png'],
            chats: ['groupChatA', 'groupChatB'],
        });
    });

    test('merges and splits group chats and validates missing id / missing source', async () => {
        const badMerge = await request(app).post('/api/chats/group/merge').send({
            segments: [{ source: 'groupChatA' }],
            target_name: 'x',
        });
        expect(badMerge.status).toBe(400);

        const mergeRes = await request(app).post('/api/chats/group/merge').send({
            id: 'group-1',
            segments: [{ source: 'groupChatA' }, { source: 'groupChatB' }],
            target_name: 'group-merged',
        });
        expect(mergeRes.status).toBe(200);
        expect(mergeRes.body.ok).toBe(true);
        const merged = await getChatRepo().get(HANDLE, '', 'group-merged', { isGroup: true, groupId: 'group-merged' });
        expect(merged.body.map(m => m.mes)).toEqual(['gA1', 'gA2', 'gB1']);
        expect(typeof merged.header.chat_metadata.integrity).toBe('string');
        expect((await getGroupRepo().get(HANDLE, 'group-1')).chats).toEqual(['groupChatA', 'groupChatB', 'group-merged']);

        const missingSplit = await request(app).post('/api/chats/group/split').send({
            id: 'group-1',
            source_file_name: 'nope',
            split_points: [1],
            target_names: ['a', 'b'],
        });
        expect(missingSplit.status).toBe(404);

        const splitRes = await request(app).post('/api/chats/group/split').send({
            id: 'group-1',
            source_file_name: 'groupChatA',
            split_points: [1],
            target_names: ['gpart1', 'gpart2'],
        });
        expect(splitRes.status).toBe(200);
        expect(splitRes.body.new_chats.map(c => c.file_name)).toEqual(['gpart1', 'gpart2']);
        const part1 = await getChatRepo().get(HANDLE, '', 'gpart1', { isGroup: true, groupId: 'gpart1' });
        const part2 = await getChatRepo().get(HANDLE, '', 'gpart2', { isGroup: true, groupId: 'gpart2' });
        expect(part1.body.map(m => m.mes)).toEqual(['gA1']);
        expect(part2.body.map(m => m.mes)).toEqual(['gA2']);
        expect((await getGroupRepo().get(HANDLE, 'group-1')).chats).toEqual(['groupChatA', 'groupChatB', 'group-merged', 'gpart1', 'gpart2']);
    });
});
