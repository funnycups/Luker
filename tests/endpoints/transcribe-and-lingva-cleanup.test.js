// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { SECRET_KEYS, SecretManager } from '../../src/secrets/manager.js';
import { initStorage } from '../../src/storage/index.js';
import { reloadConfigCache } from '../../src/util.js';

const fetchMock = jest.fn();

jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    default: fetchMock,
    __esModule: true,
}));

const { router: translateRouter } = await import('../../src/endpoints/translate.js');
const { router: openaiRouter } = await import('../../src/endpoints/openai.js');
const { router: speechRouter } = await import('../../src/endpoints/speech.js');
const { router: koboldRouter } = await import('../../src/endpoints/backends/kobold.js');

describe('endpoint HTTP error handling and temp upload cleanup', () => {
    const handle = 'transcribe-cleanup-user';
    let tempRoot;
    let uploadsDir;
    let userRoot;
    let dirs;
    let prevAllowKeysEnv;
    let app;
    let koboldServer;
    let koboldUrl;

    function makeApp() {
        const inst = express();
        inst.set('uploadsPath', uploadsDir);
        inst.use(express.json());
        inst.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        inst.use('/api/translate', translateRouter);
        inst.use('/api/openai', openaiRouter);
        inst.use('/api/speech', speechRouter);
        inst.use('/api/backends/kobold', koboldRouter);
        return inst;
    }

    beforeAll(async () => {
        prevAllowKeysEnv = process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        process.env.LUKER_ALLOW_KEYS_EXPOSURE = 'true';
        reloadConfigCache();

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-transcribe-cleanup-'));
        uploadsDir = path.join(tempRoot, 'uploads');
        fs.mkdirSync(uploadsDir, { recursive: true });
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
            vectors: path.join(userRoot, 'vectors'),
            chats: path.join(userRoot, 'chats'),
            characters: path.join(userRoot, 'characters'),
        };
        fs.mkdirSync(dirs.vectors, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle: ${h}`);
            },
        });

        const sm = new SecretManager(dirs);
        sm.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-test', 'OpenAI');
        sm.writeSecret(SECRET_KEYS.CHUTES, 'sk-chutes-test', 'Chutes');
        sm.writeSecret(SECRET_KEYS.ELEVENLABS, 'sk-eleven-test', 'Eleven');

        app = makeApp();

        koboldServer = http.createServer((_req, res) => {
            res.writeHead(502, { 'Content-Type': 'text/plain' });
            res.end('upstream down');
        });
        await new Promise((resolve) => koboldServer.listen(0, '127.0.0.1', resolve));
        koboldUrl = `http://127.0.0.1:${koboldServer.address().port}`;
    });

    beforeEach(() => {
        fetchMock.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        if (koboldServer) {
            await new Promise((resolve) => koboldServer.close(resolve));
        }
        if (prevAllowKeysEnv === undefined) {
            delete process.env.LUKER_ALLOW_KEYS_EXPOSURE;
        } else {
            process.env.LUKER_ALLOW_KEYS_EXPOSURE = prevAllowKeysEnv;
        }
        reloadConfigCache();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('/api/translate/lingva returns 500 immediately on non-2xx without reading response body twice', async () => {
        const upstreamRes = new Response('lingva down', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'content-type': 'text/plain' },
        });
        fetchMock.mockResolvedValueOnce(upstreamRes);

        const res = await request(app)
            .post('/api/translate/lingva')
            .send({ text: 'hello', lang: 'zh' });

        expect(res.status).toBe(500);
        expect(upstreamRes.bodyUsed).toBe(true);
    });

    test('/api/openai/transcribe-audio removes uploaded temp file when upstream returns 500', async () => {
        fetchMock.mockResolvedValueOnce(new Response('upstream failed', {
            status: 500,
            statusText: 'Internal Server Error',
        }));

        const res = await request(app)
            .post('/api/openai/transcribe-audio')
            .field('model', 'whisper-1')
            .attach('avatar', Buffer.from('fake-wav-bytes'), 'openai-500.wav');

        expect(res.status).toBe(500);
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
    });

    test('/api/openai/chutes/transcribe-audio removes uploaded temp file when upstream returns non-2xx', async () => {
        fetchMock.mockResolvedValueOnce(new Response('chutes failed', {
            status: 502,
            statusText: 'Bad Gateway',
        }));

        const res = await request(app)
            .post('/api/openai/chutes/transcribe-audio')
            .field('model', 'whisper-large-v3')
            .attach('avatar', Buffer.from('fake-wav-bytes'), 'chutes-500.wav');

        expect(res.status).toBe(500);
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
    });

    test('/api/speech/elevenlabs/recognize removes uploaded temp file when upstream returns non-2xx', async () => {
        fetchMock.mockResolvedValueOnce(new Response('eleven failed', {
            status: 503,
            statusText: 'Service Unavailable',
        }));

        const res = await request(app)
            .post('/api/speech/elevenlabs/recognize')
            .field('model', 'scribe_v1')
            .attach('avatar', Buffer.from('fake-wav-bytes'), 'eleven-500.wav');

        expect(res.status).toBe(500);
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
    });

    test('/api/backends/kobold/transcribe-audio removes uploaded temp file when upstream fails before read', async () => {
        const res = await request(app)
            .post('/api/backends/kobold/transcribe-audio')
            .field('server', koboldUrl)
            .field('secret_id', 'sec-does-not-exist')
            .attach('avatar', Buffer.from('fake-wav-bytes'), 'kobold-bad.wav');

        expect(res.status).toBe(400);
        expect(fs.readdirSync(uploadsDir)).toEqual([]);
    });
});
