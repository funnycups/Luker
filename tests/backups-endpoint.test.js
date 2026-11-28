import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, test } from '@jest/globals';

import { ensureRun, trackScope } from './harness/jest-run.js';
import { currentScopeForResources } from './harness/storage-scope.js';
import { setConfigFilePath } from '../src/util.js';

let backupsRouter;

function makeApp(backupsDir) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = {
            profile: { handle: 'tester' },
            directories: { backups: backupsDir },
        };
        next();
    });
    app.use('/api/backups', backupsRouter);
    return app;
}

describe('backups endpoint /api/backups/chat/*', () => {
    beforeAll(async () => {
        const run = await ensureRun();
        const scope = trackScope(await run.scope({ kind: 'scenario', label: 'backups-endpoint-config' }));
        const cfgDir = (await scope.directory('cfg')).path;
        const cfgPath = path.join(cfgDir, 'config.yaml');
        fs.writeFileSync(cfgPath, 'backups:\n  chat:\n    enabled: true\n', 'utf8');
        setConfigFilePath(cfgPath);
        ({ router: backupsRouter } = await import('../src/endpoints/backups.js'));
    });

    let caseDir;

    beforeEach(async () => {
        caseDir = (await currentScopeForResources().directory('case')).path;
    });

    test('returns an empty list when the backups directory does not exist', async () => {
        const missingDir = path.join(caseDir, 'does-not-exist');
        const app = makeApp(missingDir);
        const res = await request(app).post('/api/backups/chat/get').send({});
        expect(res.status).toBe(200);
        expect(res.body).toEqual([]);
    });

    test('returns 500 with an error payload when the backups path is not a directory', async () => {
        const fileNotDir = path.join(caseDir, 'backups-file');
        fs.writeFileSync(fileNotDir, 'not a directory', 'utf8');
        const app = makeApp(fileNotDir);
        const res = await request(app).post('/api/backups/chat/get').send({});
        expect(res.status).toBe(500);
        expect(typeof res.body?.error).toBe('string');
        expect(res.body.error.length).toBeGreaterThan(0);
    });

    test('skips an unreadable backup file and still returns readable chat backups', async () => {
        const backupsDir = path.join(caseDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });
        const goodFile = path.join(backupsDir, 'chat_alice_20260101-120000.jsonl');
        const unreadableFile = path.join(backupsDir, 'chat_bob_20260101-120001.jsonl');
        fs.writeFileSync(
            goodFile,
            '{"chat_metadata":{}}\n{"name":"Alice","is_user":false,"mes":"hello","send_date":"2026-01-01T12:00:00.000Z"}\n',
            'utf8',
        );
        fs.writeFileSync(unreadableFile, '{"chat_metadata":{}}\n', 'utf8');
        fs.chmodSync(unreadableFile, 0o000);
        try {
            const app = makeApp(backupsDir);
            const res = await request(app).post('/api/backups/chat/get').send({});
            expect(res.status).toBe(200);
            expect(res.body.map(item => item.file_name)).toEqual(['chat_alice_20260101-120000.jsonl']);
        } finally {
            fs.chmodSync(unreadableFile, 0o644);
        }
    });

    test('returns 400 when name is missing or non-string on delete and download', async () => {
        const backupsDir = path.join(caseDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });
        const app = makeApp(backupsDir);

        expect((await request(app).post('/api/backups/chat/delete').send({})).status).toBe(400);
        expect((await request(app).post('/api/backups/chat/delete').send({ name: 123 })).status).toBe(400);
        expect((await request(app).post('/api/backups/chat/download').send({})).status).toBe(400);
        expect((await request(app).post('/api/backups/chat/download').send({ name: null })).status).toBe(400);
    });

    test('POST /api/backups/chat/prune rejects non-boolean dryRun with 400', async () => {
        const backupsDir = path.join(caseDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });
        const app = makeApp(backupsDir);

        expect((await request(app).post('/api/backups/chat/prune').send({ dryRun: 'yes' })).status).toBe(400);
        expect((await request(app).post('/api/backups/chat/prune').send({ dryRun: 1 })).status).toBe(400);
    });

    test('POST /api/backups/chat/prune previews with dryRun and prunes to latest 1 per character while preserving non-native files', async () => {
        const backupsDir = path.join(caseDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });

        const writeWithMtime = (name, content, mtimeMs) => {
            const p = path.join(backupsDir, name);
            fs.writeFileSync(p, content, 'utf8');
            fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
        };

        writeWithMtime('chat_alice_20260101-100000.jsonl', 'alice-old', 1000);
        writeWithMtime('chat_alice_20260101-110000.jsonl', 'alice-new', 2000);
        writeWithMtime('chat_bob_20260101-100000.jsonl', 'bob-old', 1000);
        writeWithMtime('chat_bob_20260101-110000.jsonl', 'bob-new', 2000);
        writeWithMtime('chat_manual.jsonl', 'manual-keep', 500);
        writeWithMtime('settings_tester_20260101-100000.json', '{"s":1}', 1000);

        const app = makeApp(backupsDir);
        const expectedBytes = Buffer.byteLength('alice-old') + Buffer.byteLength('bob-old');

        const dryRes = await request(app).post('/api/backups/chat/prune').send({ dryRun: true });
        expect(dryRes.status).toBe(200);
        expect(dryRes.body).toEqual({
            ok: true,
            dryRun: true,
            deletedCount: 2,
            freedBytes: expectedBytes,
            keptCount: 2,
        });
        expect(fs.readdirSync(backupsDir)).toHaveLength(6);

        const liveRes = await request(app).post('/api/backups/chat/prune').send({});
        expect(liveRes.status).toBe(200);
        expect(liveRes.body).toEqual({
            ok: true,
            dryRun: false,
            deletedCount: 2,
            freedBytes: expectedBytes,
            keptCount: 2,
        });
        expect(fs.readdirSync(backupsDir).sort()).toEqual([
            'chat_alice_20260101-110000.jsonl',
            'chat_bob_20260101-110000.jsonl',
            'chat_manual.jsonl',
            'settings_tester_20260101-100000.json',
        ]);
    });

    test('POST /api/backups/chat/prune returns zero counts on missing directory and 500 on non-directory', async () => {
        const missingDir = path.join(caseDir, 'no-such-dir');
        const missingRes = await request(makeApp(missingDir)).post('/api/backups/chat/prune').send({});
        expect(missingRes.status).toBe(200);
        expect(missingRes.body).toEqual({
            ok: true,
            dryRun: false,
            deletedCount: 0,
            freedBytes: 0,
            keptCount: 0,
        });

        const fileNotDir = path.join(caseDir, 'backups-file');
        fs.writeFileSync(fileNotDir, 'not a dir', 'utf8');
        const errRes = await request(makeApp(fileNotDir)).post('/api/backups/chat/prune').send({});
        expect(errRes.status).toBe(500);
        expect(typeof errRes.body?.error).toBe('string');
        expect(errRes.body.error.length).toBeGreaterThan(0);
    });
});
