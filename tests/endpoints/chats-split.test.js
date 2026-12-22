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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-chats-split-'));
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

    await getChatRepo().save(
        HANDLE,
        'Aqua',
        'chatA',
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

describe('POST /api/chats/split', () => {
    test('splits at points [2] into two parts', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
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
    });

    test('non-ascending split_points returns 400', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [3, 2],
            target_names: ['a', 'b', 'c'],
        });
        expect(res.status).toBe(400);
    });

    test('point at 0 returns 400', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [0],
            target_names: ['a', 'b'],
        });
        expect(res.status).toBe(400);
    });

    test('point at body.length returns 400', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [5],
            target_names: ['a', 'b'],
        });
        expect(res.status).toBe(400);
    });

    test('target_names length mismatch returns 400', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
            target_names: ['a'],
        });
        expect(res.status).toBe(400);
    });

    test('per-segment name conflict gets independent (2) suffix', async () => {
        await getChatRepo().save(
            HANDLE,
            'Aqua',
            'part1',
            { user_name: 'U', character_name: 'Aqua', create_date: '', chat_metadata: {} },
            [],
            null,
        );
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
            target_names: ['part1', 'part2'],
        });
        expect(res.status).toBe(200);
        expect(res.body.new_chats[0].file_name).toBe('part1 (2)');
        expect(res.body.new_chats[1].file_name).toBe('part2');
    });

    test('defaults target_names when omitted', async () => {
        const res = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
        });
        expect(res.status).toBe(200);
        expect(res.body.new_chats[0].file_name).toBe('chatA part 1');
        expect(res.body.new_chats[1].file_name).toBe('chatA part 2');
    });

    test('segment 1 validation, slot exhaustion, and read-only failures preserve 400, 409, and 503 status codes', async () => {
        const invalidRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
            target_names: ['///', 'part2'],
        });
        expect(invalidRes.status).toBe(400);
        expect(invalidRes.body).toEqual({ ok: false, error: 'target_name_invalid' });

        const nearLimitBase = 'f'.repeat(235);
        await getChatRepo().save(
            HANDLE,
            'Aqua',
            nearLimitBase,
            { chat_metadata: {} },
            [],
            null,
        );
        const exhaustedRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
            target_names: [nearLimitBase, 'part2'],
        });
        expect(exhaustedRes.status).toBe(409);
        expect(exhaustedRes.body).toEqual({ ok: false, error: 'target_name_exhausted' });

        setReadOnly(true);
        const readOnlyRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
            target_names: ['ro1', 'ro2'],
        });
        setReadOnly(false);
        expect(readOnlyRes.status).toBe(503);
        expect(readOnlyRes.body).toEqual({ error: 'storage_read_only', message: 'storage is read-only: a migration is in progress' });

        // Segment 1 succeeds and segment 2 fails -> 500 with non-empty partial_writes.
        const partialRes = await request(app).post('/api/chats/split').send({
            avatar_url: 'Aqua.png',
            source_file_name: 'chatA',
            split_points: [2],
            target_names: ['written1', nearLimitBase],
        });
        expect(partialRes.status).toBe(500);
        expect(partialRes.body).toMatchObject({ ok: false, partial_writes: ['written1'] });
    });
});
