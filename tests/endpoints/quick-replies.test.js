import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as quickRepliesRouter } from '../../src/endpoints/quick-replies.js';
import { getNamedDocRepo, initStorage } from '../../src/storage/index.js';

describe('quick-replies endpoints hardening', () => {
    let tmpDir;
    let dirs;
    let app;
    const handle = 'qr-hardening-user';

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-qr-hardening-'));
        dirs = {
            root: tmpDir,
            quickreplies: path.join(tmpDir, 'QuickReplies'),
        };
        for (const dir of Object.values(dirs)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => dirs,
        });
        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle, admin: true },
                directories: dirs,
            };
            next();
        });
        app.use('/api/quick-replies', quickRepliesRouter);
    });

    beforeEach(() => {
        fs.rmSync(dirs.quickreplies, { recursive: true, force: true });
        fs.mkdirSync(dirs.quickreplies, { recursive: true });
        const settingsPath = path.join(dirs.root, 'settings.json');
        if (fs.existsSync(settingsPath)) fs.unlinkSync(settingsPath);
    });

    afterAll(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('POST /save rejects non-object body and persists trimmed name', async () => {
        const badRes = await request(app)
            .post('/api/quick-replies/save')
            .send(['not-an-object']);
        expect(badRes.status).toBe(400);

        const okRes = await request(app)
            .post('/api/quick-replies/save')
            .send({ name: '  GreetingSet  ', qrList: [] });
        expect(okRes.status).toBe(200);

        const stored = await getNamedDocRepo().get(handle, 'quickReplies', 'GreetingSet');
        expect(stored).toMatchObject({ name: 'GreetingSet', qrList: [] });
    });

    test('POST /rename returns 422 without creating target when settings.json is corrupt', async () => {
        await getNamedDocRepo().save(handle, 'quickReplies', 'OldSet', { name: 'OldSet', qrList: [] });
        fs.writeFileSync(path.join(dirs.root, 'settings.json'), '{broken-json', 'utf8');

        const res = await request(app)
            .post('/api/quick-replies/rename')
            .send({ oldName: 'OldSet', newName: 'NewSet' });
        expect(res.status).toBe(422);
        expect(await getNamedDocRepo().get(handle, 'quickReplies', 'NewSet')).toBeNull();
        expect(await getNamedDocRepo().get(handle, 'quickReplies', 'OldSet')).not.toBeNull();
    });

    test('POST /rename rolls back newName when strict delete of oldName fails', async () => {
        await getNamedDocRepo().save(handle, 'quickReplies', 'OldSet', { name: 'OldSet', qrList: [] });
        const repo = getNamedDocRepo();
        const origDelete = repo.delete.bind(repo);
        const deleteSpy = jest.spyOn(repo, 'delete').mockImplementation(async (h, bucket, name, opts) => {
            if (name === 'OldSet' && opts?.strict === true) {
                throw new Error('simulated delete failure');
            }
            return origDelete(h, bucket, name, opts);
        });

        try {
            const res = await request(app)
                .post('/api/quick-replies/rename')
                .send({ oldName: 'OldSet', newName: 'RolledBackSet' });
            expect(res.status).toBe(500);
            expect(await repo.get(handle, 'quickReplies', 'RolledBackSet')).toBeNull();
            expect(await repo.get(handle, 'quickReplies', 'OldSet')).not.toBeNull();
        } finally {
            deleteSpy.mockRestore();
        }
    });
});
