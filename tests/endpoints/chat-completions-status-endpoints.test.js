// SPDX-License-Identifier: AGPL-3.0-or-later
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const realFetchModule = await import('../../src/net/fetch.js');
const realFetch = realFetchModule.default;

const oauthCalls = [];
jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    ...realFetchModule,
    default: async (url, options) => {
        if (String(url) === 'https://oauth2.googleapis.com/token') {
            oauthCalls.push({ url: String(url), options });
            return {
                ok: true,
                status: 200,
                statusText: 'OK',
                json: async () => ({ access_token: 'oauth-test-token' }),
                text: async () => JSON.stringify({ access_token: 'oauth-test-token' }),
            };
        }
        return realFetch(url, options);
    },
}));

const { router: chatCompletionsRouter } = await import('../../src/endpoints/backends/chat-completions.js');
const { SECRET_KEYS, SecretManager } = await import('../../src/endpoints/secrets.js');
const { initStorage } = await import('../../src/storage/index.js');

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve(server.address().port);
        });
    });
}

function closeServer(server) {
    return new Promise((resolve, reject) => {
        if (!server) return resolve();
        server.close(err => (err ? reject(err) : resolve()));
        server.closeAllConnections?.();
    });
}

describe('POST /api/backends/chat-completions/status endpoint separation', () => {
    const handle = 'status-endpoints-test-user';
    let tempRoot;
    let userRoot;
    let dirs;
    /** @type {http.Server} */
    let upstreamServer;
    let upstreamBaseUrl;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders }>} */
    let upstreamHits = [];
    let serviceAccountJson;

    function makeApp() {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/backends/chat-completions', chatCompletionsRouter);
        return app;
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    function writeSettings(doc) {
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify(doc, null, 2), 'utf8');
    }

    beforeAll(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-status-endpoints-'));
        userRoot = path.join(tempRoot, handle);
        dirs = {
            root: userRoot,
            backups: path.join(userRoot, 'backups'),
        };
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle ${h}`);
            },
        });

        const { privateKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        serviceAccountJson = JSON.stringify({
            project_id: 'proj-status-test',
            client_email: 'status-test@proj-status-test.iam.gserviceaccount.com',
            private_key: privateKey,
        });

        upstreamServer = http.createServer((req, res) => {
            const url = String(req.url || '');
            upstreamHits.push({
                method: String(req.method || 'GET'),
                url,
                headers: req.headers,
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            if (url.includes('/publishers/google/models')) {
                res.end(JSON.stringify({
                    publisherModels: [{ name: 'publishers/google/models/gemini-2.5-pro' }],
                }));
                return;
            }
            if (url.includes('/v1beta/models')) {
                res.end(JSON.stringify({
                    models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }],
                }));
                return;
            }
            res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        });
        const port = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${port}`;
    });

    beforeEach(() => {
        upstreamHits = [];
        oauthCalls.length = 0;
        clearSecrets();
        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-gw', 'base-url': `${upstreamBaseUrl}/gw` },
                    ],
                },
            },
        });
    });

    afterAll(async () => {
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('Vertex base_url with Express key targets normalized origin and sends x-goog-api-key', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vx-express-stored', 'Vertex Express');

        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                base_url: `${upstreamBaseUrl}/gw/v1/`,
                proxy_password: 'stale-proxy-password',
            });

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([{ id: 'gemini-2.5-pro' }]);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1beta1/publishers/google/models');
        expect(upstreamHits[0].headers['x-goog-api-key']).toBe('vx-express-stored');
        expect(upstreamHits[0].headers.authorization).toBeUndefined();
    });

    test('Vertex base_url with Express mode and no stored key sends no auth header', async () => {
        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                base_url: `${upstreamBaseUrl}/gw/v1/`,
            });

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([{ id: 'gemini-2.5-pro' }]);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1beta1/publishers/google/models');
        expect(upstreamHits[0].headers['x-goog-api-key']).toBeUndefined();
        expect(upstreamHits[0].headers.authorization).toBeUndefined();
    });

    test('Vertex base_url with Full SA JSON targets normalized origin and sends OAuth Bearer token', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, serviceAccountJson, 'Vertex SA');

        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'full',
                vertexai_region: 'us-central1',
                base_url: `${upstreamBaseUrl}/gw/v1/`,
            });

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([{ id: 'gemini-2.5-pro' }]);
        expect(oauthCalls).toHaveLength(1);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1beta1/publishers/google/models');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer oauth-test-token');
        expect(upstreamHits[0].headers['x-goog-api-key']).toBeUndefined();
    });

    test('Vertex reverse_proxy preserves path prefix and sends proxy_password instead of stored Express key', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vx-express-stored', 'Vertex Express');

        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                reverse_proxy: `${upstreamBaseUrl}/legacy/v1`,
                proxy_password: 'vp',
            });

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([{ id: 'gemini-2.5-pro' }]);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/legacy/v1/v1beta1/publishers/google/models');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer vp');
        expect(upstreamHits[0].headers['x-goog-api-key']).toBeUndefined();
    });

    test('MakerSuite reverse_proxy keeps empty key param without leaking stored secret while base_url uses stored secret', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'ms-stored-key', 'MakerSuite');

        const proxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                reverse_proxy: `${upstreamBaseUrl}/gw/v1`,
                proxy_password: '',
            });

        expect(proxyRes.status).toBe(200);
        expect(upstreamHits[0].url).toBe('/gw/v1/v1beta/models?key=&pageSize=1000');

        const baseRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: `${upstreamBaseUrl}/gw/v1beta`,
                proxy_password: 'stale-proxy-password',
            });

        expect(baseRes.status).toBe(200);
        expect(upstreamHits[1].url).toBe('/gw/v1beta/models?key=ms-stored-key&pageSize=1000');
    });

    test('MakerSuite base_url without stored key omits key query param', async () => {
        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: `${upstreamBaseUrl}/gw/v1beta`,
                proxy_password: 'stale-proxy-password',
            });

        expect(res.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1beta/models?pageSize=1000');
    });

    test('OpenAI and Claude reverse_proxy ignore stored active keys while base_url ignores stale proxy_password', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-stored', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-claude-stored', 'Claude');

        const openaiProxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/gw`,
                proxy_password: '',
            });
        expect(openaiProxyRes.status).toBe(200);
        expect(upstreamHits[0].url).toBe('/gw/v1/models');
        expect(upstreamHits[0].headers.authorization).not.toBe('Bearer sk-openai-stored');

        const openaiBaseRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/gw/v1`,
                proxy_password: 'stale-proxy-password',
            });
        expect(openaiBaseRes.status).toBe(200);
        expect(upstreamHits[1].url).toBe('/gw/v1/models');
        expect(upstreamHits[1].headers.authorization).toBe('Bearer sk-openai-stored');

        const claudeProxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'claude',
                reverse_proxy: `${upstreamBaseUrl}/legacy`,
                proxy_password: '',
            });
        expect(claudeProxyRes.status).toBe(200);
        expect(upstreamHits[2].url).toBe('/legacy/models');
        expect(upstreamHits[2].headers['x-api-key']).toBeUndefined();

        const claudeBaseRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'claude',
                base_url: `${upstreamBaseUrl}/gw`,
                proxy_password: 'stale-proxy-password',
            });
        expect(claudeBaseRes.status).toBe(200);
        expect(upstreamHits[3].url).toBe('/gw/models');
        expect(upstreamHits[3].headers['x-api-key']).toBe('sk-claude-stored');
    });

    test('OpenAI base_url without stored key omits Authorization header instead of sending empty Bearer', async () => {
        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/gw/v1`,
                proxy_password: 'stale-proxy-password',
            });

        expect(res.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1/models');
        expect(upstreamHits[0].headers.authorization).toBeUndefined();
    });

    test.each([
        { source: 'vertexai', reverse_proxy: 'not-a-url' },
        { source: 'vertexai', reverse_proxy: 'ftp://127.0.0.1/legacy/v1' },
        { source: 'openai', reverse_proxy: 'not-a-url' },
        { source: 'openai', reverse_proxy: 'ftp://127.0.0.1/v1' },
        { source: 'makersuite', reverse_proxy: 'not-a-url' },
        { source: 'makersuite', reverse_proxy: 'ftp://127.0.0.1/gw/v1' },
    ])('non-draft $source rejects invalid reverse_proxy ($reverse_proxy) with HTTP 400 invalid_url', async ({ source, reverse_proxy }) => {
        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: source,
                reverse_proxy,
                proxy_password: 'vp',
            });

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ error: true, code: 'invalid_url' });
        expect(upstreamHits).toHaveLength(0);
    });

    test.each([
        { source: 'vertexai', base_url: 'not-a-url' },
        { source: 'vertexai', base_url: 'ftp://127.0.0.1/gw/v1' },
        { source: 'openai', base_url: 'not-a-url' },
        { source: 'openai', base_url: 'ftp://127.0.0.1/gw/v1' },
        { source: 'claude', base_url: 'not-a-url' },
        { source: 'claude', base_url: 'ftp://127.0.0.1/gw/v1' },
        { source: 'makersuite', base_url: 'not-a-url' },
        { source: 'makersuite', base_url: 'ftp://127.0.0.1/gw/v1beta' },
    ])('non-draft $source rejects invalid base_url ($base_url) with HTTP 400 invalid_url', async ({ source, base_url }) => {
        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: source,
                base_url,
            });

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ error: true, code: 'invalid_url' });
        expect(upstreamHits).toHaveLength(0);
    });

    test('non-draft vertexai with invalid vertexai_region in official mode preserves bypass error shape', async () => {
        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_region: 'invalid region!!',
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ error: true, bypass: true, data: { data: [] } });
        expect(upstreamHits).toHaveLength(0);
    });

    test('draft probe for makersuite reverse_proxy with empty proxy_password preserves ?key= while draft_no_auth omits ?key=', async () => {
        const proxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                draft_probe: true,
                reverse_proxy: `${upstreamBaseUrl}/gw`,
                proxy_password: '',
            });

        expect(proxyRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/gw/v1beta/models?key=&pageSize=1000');

        const noAuthRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                draft_probe: true,
                draft_no_auth: true,
                reverse_proxy: `${upstreamBaseUrl}/gw`,
            });

        expect(noAuthRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(2);
        expect(upstreamHits[1].url).toBe('/gw/v1beta/models?pageSize=1000');
    });

    test('rejects deleted secret_id with HTTP 400 on both normal and draft_probe status requests', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-active', 'OpenAI Active', { activate: true });
        const deletedId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-openai-deleted', 'OpenAI Deleted', { activate: false });
        manager.deleteSecret(SECRET_KEYS.OPENAI, deletedId);

        const normalRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/gw/v1`,
                secret_id: deletedId,
            });

        expect(normalRes.status).toBe(400);
        expect(normalRes.body).toMatchObject({ error: true });
        expect(upstreamHits).toHaveLength(0);

        const settingsPath = path.join(userRoot, 'settings.json');
        fs.writeFileSync(settingsPath, JSON.stringify({
            extension_settings: {
                connectionManager: {
                    profiles: [{ base_url: `${upstreamBaseUrl}/gw/v1` }],
                },
            },
        }), 'utf8');
        try {
            const draftRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'openai',
                    draft_probe: true,
                    base_url: `${upstreamBaseUrl}/gw/v1`,
                    secret_id: deletedId,
                });

            expect(draftRes.status).toBe(400);
            expect(draftRes.body).toMatchObject({ error: true, code: 'secret_not_found' });
            expect(upstreamHits).toHaveLength(0);
        } finally {
            if (fs.existsSync(settingsPath)) fs.unlinkSync(settingsPath);
        }
    });

    test('vertexai rejects deleted secret_id with HTTP 400 on both normal and draft_probe status requests', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vx-active', 'Vertex Active', { activate: true });
        const deletedId = manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vx-deleted', 'Vertex Deleted', { activate: false });
        manager.deleteSecret(SECRET_KEYS.VERTEXAI, deletedId);

        const normalRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                base_url: `${upstreamBaseUrl}/gw/v1`,
                secret_id: deletedId,
            });

        expect(normalRes.status).toBe(400);
        expect(normalRes.body).toMatchObject({ error: true });
        expect(upstreamHits).toHaveLength(0);

        const settingsPath = path.join(userRoot, 'settings.json');
        fs.writeFileSync(settingsPath, JSON.stringify({
            extension_settings: {
                connectionManager: {
                    profiles: [{ base_url: `${upstreamBaseUrl}/gw/v1` }],
                },
            },
        }), 'utf8');
        try {
            const draftRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'vertexai',
                    vertexai_auth_mode: 'express',
                    vertexai_region: 'us-central1',
                    draft_probe: true,
                    base_url: `${upstreamBaseUrl}/gw/v1`,
                    secret_id: deletedId,
                });

            expect(draftRes.status).toBe(400);
            expect(draftRes.body).toMatchObject({ error: true, code: 'secret_not_found' });
            expect(upstreamHits).toHaveLength(0);
        } finally {
            if (fs.existsSync(settingsPath)) fs.unlinkSync(settingsPath);
        }
    });

    test('supports Z.AI and keyless custom base_url probing across cloud sources', async () => {
        const zaiRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'zai',
                base_url: `${upstreamBaseUrl}/zai/v4`,
            });
        expect(zaiRes.status).toBe(200);
        expect(upstreamHits[0].url).toBe('/zai/v4/models');
        expect(upstreamHits[0].headers.authorization).toBeUndefined();

        const minimaxRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'minimax',
                base_url: `${upstreamBaseUrl}/mm/v1`,
            });
        expect(minimaxRes.status).toBe(200);
        expect(upstreamHits[1].url).toBe('/mm/v1/models');
        expect(upstreamHits[1].headers.authorization).toBeUndefined();

        const cohereRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'cohere',
                base_url: upstreamBaseUrl,
            });
        expect(cohereRes.status).toBe(200);
        expect(upstreamHits[2].url).toBe('/v1/models');
        expect(upstreamHits[2].headers.authorization).toBeUndefined();

        const cohereV2Res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'cohere',
                base_url: `${upstreamBaseUrl}/cohere/v2`,
            });
        expect(cohereV2Res.status).toBe(200);
        expect(upstreamHits[3].url).toBe('/cohere/v1/models');
    });

    test('forwards non-reserved additional_parameters.include_headers and isolates self-supplied custom_include_headers across MakerSuite, VertexAI, OpenAI, Mistral, xAI, and Moonshot', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'ms-stored-secret', 'MakerSuite');
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'vx-stored-secret', 'Vertex');
        manager.writeSecret(SECRET_KEYS.OPENAI, 'oai-stored-secret', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.MISTRALAI, 'mistral-stored-secret', 'Mistral');
        manager.writeSecret(SECRET_KEYS.XAI, 'xai-stored-secret', 'xAI');
        manager.writeSecret(SECRET_KEYS.MOONSHOT, 'moonshot-stored-secret', 'Moonshot');

        // 1. MakerSuite with additional_parameters.include_headers: non-reserved header is sent, reserved header dropped, saved key preserved.
        const msAddRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: `${upstreamBaseUrl}/gw/v1beta`,
                additional_parameters: {
                    include_headers: 'X-Gateway-Id: gw-ms\nx-goog-api-key: hijack\nAuthorization: Bearer hijack',
                },
            });
        expect(msAddRes.status).toBe(200);
        expect(upstreamHits.at(-1).url).toBe('/gw/v1beta/models?key=ms-stored-secret&pageSize=1000');
        expect(upstreamHits.at(-1).headers['x-gateway-id']).toBe('gw-ms');
        expect(upstreamHits.at(-1).headers['x-goog-api-key']).toBeUndefined();
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        // 2. MakerSuite with legacy custom_include_headers self-supplied auth suppresses saved key and omits ?key=.
        const msSelfRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: `${upstreamBaseUrl}/gw/v1beta`,
                custom_include_headers: 'x-goog-api-key: AIzaSelfOnly',
            });
        expect(msSelfRes.status).toBe(200);
        expect(upstreamHits.at(-1).url).toBe('/gw/v1beta/models?pageSize=1000');
        expect(upstreamHits.at(-1).headers['x-goog-api-key']).toBe('AIzaSelfOnly');

        // 3. VertexAI with additional_parameters.include_headers merges ordinary header alongside stored Express key.
        const vxAddRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                base_url: `${upstreamBaseUrl}/gw/v1`,
                additional_parameters: {
                    include_headers: 'X-Vertex-Route: edge\nAuthorization: Bearer hijack',
                },
            });
        expect(vxAddRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers['x-vertex-route']).toBe('edge');
        expect(upstreamHits.at(-1).headers['x-goog-api-key']).toBe('vx-stored-secret');
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        // 4. VertexAI with legacy custom_include_headers self-supplied auth suppresses stored Express key.
        const vxSelfRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                base_url: `${upstreamBaseUrl}/gw/v1`,
                custom_include_headers: 'Authorization: Bearer vx-self-token',
            });
        expect(vxSelfRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer vx-self-token');
        expect(upstreamHits.at(-1).headers['x-goog-api-key']).toBeUndefined();

        // 5. OpenAI, Mistral, xAI, Moonshot with additional_parameters.include_headers forward ordinary headers without leaking reserved overrides.
        for (const [source, expectedSecret] of [
            ['openai', 'oai-stored-secret'],
            ['mistralai', 'mistral-stored-secret'],
            ['xai', 'xai-stored-secret'],
            ['moonshot', 'moonshot-stored-secret'],
        ]) {
            const res = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: source,
                    base_url: `${upstreamBaseUrl}/${source}/v1`,
                    draft_probe: true,
                    additional_parameters: {
                        include_headers: `X-Source-Tag: ${source}\nAuthorization: Bearer hijack`,
                    },
                });
            expect(res.status).toBe(200);
            expect(upstreamHits.at(-1).headers['x-source-tag']).toBe(source);
            expect(upstreamHits.at(-1).headers.authorization).toBe(`Bearer ${expectedSecret}`);
        }
    });

    test('POST /status validates network_proxy protocol and routes custom model-list requests through network_proxy', async () => {
        const proxyHits = [];
        const proxyServer = http.createServer((req, res) => {
            proxyHits.push(String(req.url));
            const destination = new URL(String(req.url));
            const upstream = http.request({
                hostname: destination.hostname,
                port: destination.port,
                path: `${destination.pathname}${destination.search}`,
                method: req.method,
                headers: req.headers,
            }, upstreamResponse => {
                res.writeHead(upstreamResponse.statusCode, upstreamResponse.headers);
                upstreamResponse.pipe(res);
            });
            upstream.on('error', () => {
                res.writeHead(502);
                res.end();
            });
            req.pipe(upstream);
        });
        const proxyPort = await listen(proxyServer);
        const proxyUrl = `http://127.0.0.1:${proxyPort}`;

        try {
            const badProxyRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'custom',
                    custom_url: `${upstreamBaseUrl}/v1`,
                    network_proxy: 'ftp://127.0.0.1:21',
                });
            expect(badProxyRes.status).toBe(400);
            expect(badProxyRes.body.message).toMatch(/Unsupported proxy protocol/);
            expect(proxyHits).toHaveLength(0);

            const okProxyRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'custom',
                    custom_url: `${upstreamBaseUrl}/v1`,
                    network_proxy: proxyUrl,
                });
            expect(okProxyRes.status).toBe(200);
            expect(proxyHits).toHaveLength(1);
            expect(proxyHits[0]).toContain(`${upstreamBaseUrl}/v1/models`);
        } finally {
            await closeServer(proxyServer);
        }
    });
});
