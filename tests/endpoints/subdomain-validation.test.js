// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const fetchMock = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({
    default: (...args) => fetchMock(...args),
}));

const { buildValidatedSubdomainUrl } = await import('../../src/util/base-url.js');
const { router: azureRouter } = await import('../../src/endpoints/azure.js');
const { router: openaiRouter } = await import('../../src/endpoints/openai.js');
const { getOpenAIBatchVector } = await import('../../src/vectors/openai-vectors.js');
const { SECRET_KEYS, SecretManager } = await import('../../src/secrets/manager.js');

describe('Dynamic subdomain hostname validation', () => {
    let tempRoot;
    let uploadsDir;
    let dirs;

    beforeAll(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-subdomain-val-'));
        uploadsDir = path.join(tempRoot, 'uploads');
        dirs = {
            root: path.join(tempRoot, 'user'),
            backups: path.join(tempRoot, 'user', 'backups'),
        };
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(uploadsDir, { recursive: true });

        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.AZURE_TTS, 'azure-key', 'Azure');
        manager.writeSecret(SECRET_KEYS.CHUTES, 'chutes-key', 'Chutes');
    });

    afterAll(() => {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
        fetchMock.mockReset();
    });

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use(multer({ dest: uploadsDir }).single('avatar'));
        app.use((req, _res, next) => {
            req.user = { profile: { handle: 'sub-user' }, directories: dirs };
            next();
        });
        app.use('/api/azure', azureRouter);
        app.use('/api/openai', openaiRouter);
        return app;
    }

    test('buildValidatedSubdomainUrl accepts valid single and multi-label hostnames and rejects injection attempts', () => {
        expect(buildValidatedSubdomainUrl({
            subdomain: 'eastus',
            suffix: '.tts.speech.microsoft.com',
            path: '/cognitiveservices/v1',
        })).toBe('https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');

        expect(buildValidatedSubdomainUrl({
            subdomain: 'chutes-whisper.v2',
            suffix: '.chutes.ai',
            path: '/transcribe',
            allowMultipleLabels: true,
        })).toBe('https://chutes-whisper.v2.chutes.ai/transcribe');

        const badInputs = [
            'evil.com@',
            'evil.com#',
            'evil.com?',
            'evil.com/path',
            'a:8080',
            '-leading',
            'trailing-',
            'has space',
            '',
            'a'.repeat(64),
        ];

        for (const bad of badInputs) {
            expect(() => buildValidatedSubdomainUrl({
                subdomain: bad,
                suffix: '.chutes.ai',
                path: '/v1',
                allowMultipleLabels: true,
            })).toThrow();
        }

        // Single-label mode rejects dots (Azure region must be a single DNS label).
        expect(() => buildValidatedSubdomainUrl({
            subdomain: 'eastus.attacker',
            suffix: '.tts.speech.microsoft.com',
            path: '/cognitiveservices/v1',
        })).toThrow();
    });

    test.each([
        'evil.com#',
        'evil.com@eastus',
        'eastus.attacker',
        'eastus/foo',
        '-eastus',
    ])('Azure TTS /list and /generate reject invalid region (%s) with 400 and no outbound fetch', async (badRegion) => {
        const listRes = await request(makeApp())
            .post('/api/azure/list')
            .send({ region: badRegion });
        expect(listRes.status).toBe(400);

        const genRes = await request(makeApp())
            .post('/api/azure/generate')
            .send({ region: badRegion, text: 'hello', voice: 'en-US-AriaNeural' });
        expect(genRes.status).toBe(400);

        expect(fetchMock).not.toHaveBeenCalled();
    });

    test.each([
        'attacker.example/#',
        'user@attacker.example',
        'bad..label',
        'model?x=1',
    ])('Chutes /transcribe-audio and embedding reject invalid model subdomain (%s) with 400', async (badModel) => {
        const res = await request(makeApp())
            .post('/api/openai/chutes/transcribe-audio')
            .field('model', badModel)
            .attach('avatar', Buffer.from('fake-audio'), { filename: 'a.wav', contentType: 'audio/wav' });
        expect(res.status).toBe(400);

        await expect(getOpenAIBatchVector(['hello'], 'chutes', dirs, badModel))
            .rejects.toMatchObject({ status: 400 });

        expect(fetchMock).not.toHaveBeenCalled();
    });
});
