import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { flushChatBackups } from '../../src/chats/backups.js';
import { router } from '../../src/endpoints/chats.js';
import { getChatRepo, initStorage, setReadOnly } from '../../src/storage/index.js';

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
