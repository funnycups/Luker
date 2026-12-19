import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { getGoogleApiConfig, getVertexAIAuth, router as googleRouter } from '../../src/endpoints/google.js';
import { SECRET_KEYS, SecretManager } from '../../src/endpoints/secrets.js';

describe('Google AI Studio config and native TTS endpoint', () => {
    let tempDir;
    let directories;
    let firstKeyId;
    let activeKeyId;

    beforeAll(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-google-tts-test-'));
        directories = { root: tempDir, backups: tempDir };
        const manager = new SecretManager(directories);
        firstKeyId = manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'key-slot-one', 'TTS Direct Key');
        activeKeyId = manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'key-slot-two-active', 'Global Active Key');
    });

    afterAll(() => {
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    function makeReq(body) {
        return {
            body,
            user: { directories },
        };
    }

    test('normalizes MakerSuite base_url and reverse_proxy without duplicating /v1beta', async () => {
        const withVersion = await getGoogleApiConfig(
            makeReq({ api: 'makersuite', base_url: 'https://proxy.example/v1beta/' }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(withVersion.url).toBe('https://proxy.example/v1beta/models/gemini-3.1-flash-tts-preview:generateContent');

        const withPrefixAndVersion = await getGoogleApiConfig(
            makeReq({ api: 'makersuite', base_url: 'https://proxy.example/gemini/v1beta' }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(withPrefixAndVersion.url).toBe('https://proxy.example/gemini/v1beta/models/gemini-3.1-flash-tts-preview:generateContent');

        const proxyWins = await getGoogleApiConfig(
            makeReq({
                api: 'makersuite',
                base_url: 'https://ignored.example/v1beta',
                reverse_proxy: 'https://preferred.example/v1',
                proxy_password: 'pw',
            }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(proxyWins.url).toBe('https://preferred.example/v1/v1beta/models/gemini-3.1-flash-tts-preview:generateContent');
        expect(proxyWins.headers['x-goog-api-key']).toBe('pw');
    });

    test('reverse_proxy ignores saved MakerSuite secret even when proxy_password is empty', async () => {
        const cfg = await getGoogleApiConfig(
            makeReq({
                api: 'makersuite',
                reverse_proxy: 'https://preferred.example/gw',
                proxy_password: '',
            }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(cfg.url).toBe('https://preferred.example/gw/v1beta/models/gemini-3.1-flash-tts-preview:generateContent');
        expect(cfg.headers['x-goog-api-key']).toBe('');
    });

    test('uses the explicitly bound secret_id instead of the globally active secret', async () => {
        const globalCfg = await getGoogleApiConfig(
            makeReq({ api: 'makersuite', strict_secret_id: false }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(globalCfg.headers['x-goog-api-key']).toBe('key-slot-two-active');
        expect(activeKeyId).not.toBe(firstKeyId);

        const profileCfg = await getGoogleApiConfig(
            makeReq({ api: 'makersuite', secret_id: firstKeyId, strict_secret_id: true }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(profileCfg.headers['x-goog-api-key']).toBe('key-slot-one');
    });

    test('never falls back to global active key when strict_secret_id is set', async () => {
        await expect(getGoogleApiConfig(
            makeReq({ api: 'makersuite', secret_id: 'deleted-secret-id', strict_secret_id: true }),
            'gemini-3.1-flash-tts-preview',
        )).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining('deleted-secret-id'),
        });

        await expect(getGoogleApiConfig(
            makeReq({ api: 'makersuite', secret_id: '', strict_secret_id: true }),
            'gemini-3.1-flash-tts-preview',
        )).rejects.toMatchObject({
            status: 400,
        });

        // Keyless custom base_url with strict_secret_id omits x-goog-api-key rather than leaking the global key.
        const keylessCustom = await getGoogleApiConfig(
            makeReq({
                api: 'makersuite',
                base_url: 'https://gateway.local/gemini',
                secret_id: '',
                strict_secret_id: true,
            }),
            'gemini-3.1-flash-tts-preview',
        );
        expect(keylessCustom.headers).not.toHaveProperty('x-goog-api-key');
        expect(keylessCustom.url).toBe('https://gateway.local/gemini/v1beta/models/gemini-3.1-flash-tts-preview:generateContent');
    });

    test('POST /generate-native-tts returns 400 with explicit message when bound secret_id is missing', async () => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { directories };
            next();
        });
        app.use('/api/google', googleRouter);

        const res = await request(app)
            .post('/api/google/generate-native-tts')
            .send({
                text: 'Hello',
                voice: 'Zephyr',
                model: 'gemini-3.1-flash-tts-preview',
                api: 'makersuite',
                secret_id: 'nonexistent-slot',
                strict_secret_id: true,
            });

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            error: expect.stringContaining('nonexistent-slot'),
        });
    });
});

describe('Vertex AI auth and config endpoint separation', () => {
    let tempDir;
    let directories;
    let emptyDir;
    let emptyDirectories;
    let firstVertexKeyId;

    beforeAll(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vertex-auth-test-'));
        directories = { root: tempDir, backups: tempDir };
        const manager = new SecretManager(directories);
        firstVertexKeyId = manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vertex-slot-one', 'Vertex Slot One');
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vertex-slot-two-active', 'Vertex Active Slot');

        emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-vertex-empty-test-'));
        emptyDirectories = { root: emptyDir, backups: emptyDir };
    });

    afterAll(() => {
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
        if (emptyDir) {
            fs.rmSync(emptyDir, { recursive: true, force: true });
        }
    });

    function makeReq(body, dirs = directories) {
        return {
            body,
            user: { directories: dirs },
        };
    }

    test('reverse_proxy takes precedence, preserves path prefix, and never falls back to stored Vertex secret', async () => {
        const req = makeReq({
            api: 'vertexai',
            base_url: 'https://ignored.example/v1',
            reverse_proxy: 'https://vproxy.example/gw/v1beta1/',
            proxy_password: 'vp-secret',
        });

        const auth = await getVertexAIAuth(req);
        expect(auth).toMatchObject({
            authType: 'proxy',
            authHeader: 'Bearer vp-secret',
        });

        const cfg = await getGoogleApiConfig(req, 'gemini-2.5-pro');
        expect(cfg.url).toBe('https://vproxy.example/gw/v1beta1/v1/publishers/google/models/gemini-2.5-pro:generateContent');
        expect(cfg.headers.Authorization).toBe('Bearer vp-secret');
        expect(cfg.headers).not.toHaveProperty('x-goog-api-key');

        const keylessProxyReq = makeReq({
            api: 'vertexai',
            reverse_proxy: 'https://vproxy.example/gw/v1beta1/',
            proxy_password: '',
        });
        const keylessProxyAuth = await getVertexAIAuth(keylessProxyReq);
        expect(keylessProxyAuth).toMatchObject({
            authType: 'proxy',
            authHeader: 'Bearer ',
        });
    });

    test('base_url with express mode normalizes URL and honors non-active secret_id', async () => {
        const req = makeReq({
            api: 'vertexai',
            base_url: 'https://vbase.example/gw/v1/',
            vertexai_auth_mode: 'express',
            vertexai_express_project_id: 'proj-1',
            vertexai_region: 'global',
            secret_id: firstVertexKeyId,
        });

        const cfg = await getGoogleApiConfig(req, 'gemini-2.5-pro');
        expect(cfg.url).toBe('https://vbase.example/gw/v1/projects/proj-1/locations/global/publishers/google/models/gemini-2.5-pro:generateContent');
        expect(cfg.headers['x-goog-api-key']).toBe('vertex-slot-one');
        expect(cfg.headers).not.toHaveProperty('Authorization');
    });

    test('base_url with express mode allows keyless requests without auth headers', async () => {
        const req = makeReq({
            api: 'vertexai',
            base_url: 'https://vbase.example/v1',
            vertexai_auth_mode: 'express',
        }, emptyDirectories);

        const auth = await getVertexAIAuth(req);
        expect(auth).toMatchObject({
            authType: 'keyless',
            authHeader: '',
        });

        const cfg = await getGoogleApiConfig(req, 'gemini-2.5-pro');
        expect(cfg.url).toBe('https://vbase.example/v1/publishers/google/models/gemini-2.5-pro:generateContent');
        expect(cfg.headers).not.toHaveProperty('Authorization');
        expect(cfg.headers).not.toHaveProperty('x-goog-api-key');
    });

    test('base_url with full mode allows keyless requests without auth headers when no SA JSON is stored', async () => {
        const req = makeReq({
            api: 'vertexai',
            base_url: 'https://vbase.example/v1',
            vertexai_auth_mode: 'full',
        }, emptyDirectories);

        const auth = await getVertexAIAuth(req);
        expect(auth).toMatchObject({
            authType: 'keyless',
            authHeader: '',
        });

        const cfg = await getGoogleApiConfig(req, 'gemini-2.5-pro');
        expect(cfg.url).toBe('https://vbase.example/v1/publishers/google/models/gemini-2.5-pro:generateContent');
        expect(cfg.headers).not.toHaveProperty('Authorization');
        expect(cfg.headers).not.toHaveProperty('x-goog-api-key');
    });
});
