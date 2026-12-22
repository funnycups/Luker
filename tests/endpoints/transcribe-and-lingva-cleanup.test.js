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

jest.unstable_mockModule('node-fetch', () => ({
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
    let userRoot;
    let dirs;
    let prevAllowKeysEnv;
    let app;
    let koboldServer;
    let koboldUrl;

    function createTempAudio(name) {
        const filePath = path.join(tempRoot, name);
        fs.writeFileSync(filePath, Buffer.from('fake-wav-bytes'));
        return filePath;
    }

    function makeApp() {
        const inst = express();
        inst.use(express.json());
        inst.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            if (req.headers['x-test-file-path']) {
                req.file = { path: String(req.headers['x-test-file-path']) };
            }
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
        let textCalls = 0;
        let jsonCalls = 0;
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            text: async () => {
                textCalls += 1;
                return 'lingva down';
            },
            json: async () => {
                jsonCalls += 1;
                throw new Error('body used already');
            },
        });

        const res = await request(app)
            .post('/api/translate/lingva')
            .send({ text: 'hello', lang: 'zh' });

        expect(res.status).toBe(500);
        expect(textCalls).toBe(1);
        expect(jsonCalls).toBe(0);
    });

    test('/api/openai/transcribe-audio removes uploaded temp file when upstream returns 500', async () => {
        const filePath = createTempAudio('openai-500.wav');
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            text: async () => 'upstream failed',
        });

        const res = await request(app)
            .post('/api/openai/transcribe-audio')
            .set('x-test-file-path', filePath)
            .send({ model: 'whisper-1' });

        expect(res.status).toBe(500);
        expect(fs.existsSync(filePath)).toBe(false);
    });

    test('/api/openai/chutes/transcribe-audio removes uploaded temp file when upstream returns non-2xx', async () => {
        const filePath = createTempAudio('chutes-500.wav');
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 502,
            statusText: 'Bad Gateway',
            text: async () => 'chutes failed',
        });

        const res = await request(app)
            .post('/api/openai/chutes/transcribe-audio')
            .set('x-test-file-path', filePath)
            .send({ model: 'whisper-large-v3' });

        expect(res.status).toBe(500);
        expect(fs.existsSync(filePath)).toBe(false);
    });

    test('/api/speech/elevenlabs/recognize removes uploaded temp file when upstream returns non-2xx', async () => {
        const filePath = createTempAudio('eleven-500.wav');
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            text: async () => 'eleven failed',
        });

        const res = await request(app)
            .post('/api/speech/elevenlabs/recognize')
            .set('x-test-file-path', filePath)
            .send({ model: 'scribe_v1' });

        expect(res.status).toBe(500);
        expect(fs.existsSync(filePath)).toBe(false);
    });

    test('/api/backends/kobold/transcribe-audio removes uploaded temp file when upstream fails before read', async () => {
        const filePath = createTempAudio('kobold-bad.wav');
        const res = await request(app)
            .post('/api/backends/kobold/transcribe-audio')
            .set('x-test-file-path', filePath)
            .send({ server: koboldUrl, secret_id: 'sec-does-not-exist' });

        expect(res.status).toBe(400);
        expect(fs.existsSync(filePath)).toBe(false);
    });
});
