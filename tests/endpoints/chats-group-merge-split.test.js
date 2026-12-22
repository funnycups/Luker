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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-chats-group-ms-'));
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

describe('POST /api/chats/group/merge', () => {
    test('merges two group chats by id', async () => {
        const res = await request(app).post('/api/chats/group/merge').send({
            id: 'group-1',
            segments: [{ source: 'groupChatA' }, { source: 'groupChatB' }],
            target_name: 'group-merged',
        });
        expect(res.status).toBe(200);
        expect(res.body.ok).toBe(true);
        expect(res.body.new_chat.file_name).toBe('group-merged');
        const merged = await getChatRepo().get(HANDLE, '', 'group-merged', { isGroup: true, groupId: 'group-merged' });
        expect(merged.body.map(m => m.mes)).toEqual(['gA1', 'gA2', 'gB1']);
        expect(typeof merged.header.chat_metadata.integrity).toBe('string');
        expect((await getGroupRepo().get(HANDLE, 'group-1')).chats).toEqual(['groupChatA', 'groupChatB', 'group-merged']);
    });

    test('missing id returns 400', async () => {
        const res = await request(app).post('/api/chats/group/merge').send({
            segments: [{ source: 'groupChatA' }],
            target_name: 'x',
        });
        expect(res.status).toBe(400);
    });
});

describe('POST /api/chats/group/split', () => {
    test('splits group chat', async () => {
        const res = await request(app).post('/api/chats/group/split').send({
            id: 'group-1',
            source_file_name: 'groupChatA',
            split_points: [1],
            target_names: ['gpart1', 'gpart2'],
        });
        expect(res.status).toBe(200);
        expect(res.body.new_chats.map(c => c.file_name)).toEqual(['gpart1', 'gpart2']);
        const part1 = await getChatRepo().get(HANDLE, '', 'gpart1', { isGroup: true, groupId: 'gpart1' });
        const part2 = await getChatRepo().get(HANDLE, '', 'gpart2', { isGroup: true, groupId: 'gpart2' });
        expect(part1.body.map(m => m.mes)).toEqual(['gA1']);
        expect(part2.body.map(m => m.mes)).toEqual(['gA2']);
        expect((await getGroupRepo().get(HANDLE, 'group-1')).chats).toEqual(['groupChatA', 'groupChatB', 'gpart1', 'gpart2']);
    });

    test('missing source returns 404', async () => {
        const res = await request(app).post('/api/chats/group/split').send({
            id: 'group-1',
            source_file_name: 'nope',
            split_points: [1],
            target_names: ['a', 'b'],
        });
        expect(res.status).toBe(404);
    });
});
