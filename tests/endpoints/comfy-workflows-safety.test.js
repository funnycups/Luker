// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';

import { router as sdRouter } from '../../src/endpoints/stable-diffusion.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';
import { storageErrorHandler } from '../../src/middleware/storage-errors.js';

describe('ComfyUI workflow endpoints 404 and read-only write guards', () => {
    let tempRoot;
    let dirs;

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: 'comfy-wf-user' },
                directories: dirs,
            };
            next();
        });
        app.use('/api/sd', sdRouter);
        app.use(storageErrorHandler);
        return app;
    }

    beforeAll(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-comfy-wf-'));
        dirs = {
            root: tempRoot,
            comfyWorkflows: path.join(tempRoot, 'workflows'),
        };
        fs.mkdirSync(dirs.comfyWorkflows, { recursive: true });
        fs.writeFileSync(
            path.join(dirs.comfyWorkflows, 'Default_Comfy_Workflow.json'),
            JSON.stringify({ default: true }),
            'utf8',
        );
        fs.writeFileSync(
            path.join(dirs.comfyWorkflows, 'Existing.json'),
            JSON.stringify({ existing: true }),
            'utf8',
        );
    });

    afterEach(() => {
        setReadOnly(false);
    });

    afterAll(() => {
        setReadOnly(false);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('POST /api/sd/comfy/workflow returns 404 when requested workflow does not exist instead of falling back to Default_Comfy_Workflow.json', async () => {
        const missingRes = await request(makeApp())
            .post('/api/sd/comfy/workflow')
            .send({ file_name: 'NonExistent.json' });
        expect(missingRes.status).toBe(404);

        const existingRes = await request(makeApp())
            .post('/api/sd/comfy/workflow')
            .send({ file_name: 'Existing.json' });
        expect(existingRes.status).toBe(200);
        expect(JSON.parse(existingRes.text)).toContain('"existing":true');
    });

    test('save-workflow, delete-workflow, and rename-workflow enforce assertWritable and return 503 in read-only mode', async () => {
        setReadOnly(true);

        const saveRes = await request(makeApp())
            .post('/api/sd/comfy/save-workflow')
            .send({ file_name: 'New.json', workflow: '{}' });
        expect(saveRes.status).toBe(503);
        expect(saveRes.body).toMatchObject({ error: 'storage_read_only' });
        expect(fs.existsSync(path.join(dirs.comfyWorkflows, 'New.json'))).toBe(false);

        const deleteRes = await request(makeApp())
            .post('/api/sd/comfy/delete-workflow')
            .send({ file_name: 'Existing.json' });
        expect(deleteRes.status).toBe(503);
        expect(deleteRes.body).toMatchObject({ error: 'storage_read_only' });
        expect(fs.existsSync(path.join(dirs.comfyWorkflows, 'Existing.json'))).toBe(true);

        const renameRes = await request(makeApp())
            .post('/api/sd/comfy/rename-workflow')
            .send({ old_name: 'Existing.json', new_name: 'Renamed.json' });
        expect(renameRes.status).toBe(503);
        expect(renameRes.body).toMatchObject({ error: 'storage_read_only' });
        expect(fs.existsSync(path.join(dirs.comfyWorkflows, 'Existing.json'))).toBe(true);
        expect(fs.existsSync(path.join(dirs.comfyWorkflows, 'Renamed.json'))).toBe(false);
    });
});
