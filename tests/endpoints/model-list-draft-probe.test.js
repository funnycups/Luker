// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';

import { router as chatCompletionsRouter } from '../../src/endpoints/backends/chat-completions.js';
import { router as vectorsRouter } from '../../src/endpoints/vectors.js';
import { fetchGoogleModels } from '../../src/endpoints/backends/google-models.js';
import { SECRET_KEYS, SecretManager } from '../../src/endpoints/secrets.js';
import { initStorage } from '../../src/storage/index.js';
import { reloadConfigCache } from '../../src/util.js';
import {
    MAX_MODEL_LIST_BYTES,
    ProbeError,
    assertNoUrlCredentials,
    assertSavedSecretAllowedForUrl,
    createTransientProbeProxyFetch,
    mapUpstreamHttpStatusToProbeError,
    readJsonWithByteLimit,
} from '../../src/endpoints/backends/model-list-probe-utils.js';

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

function buildDirs(userRoot) {
    return {
        root: userRoot,
        backups: path.join(userRoot, 'backups'),
        characters: path.join(userRoot, 'characters'),
        chats: path.join(userRoot, 'chats'),
        groups: path.join(userRoot, 'groups'),
        groupChats: path.join(userRoot, 'group chats'),
        worlds: path.join(userRoot, 'worlds'),
        openAI_Settings: path.join(userRoot, 'OpenAI Settings'),
        novelAI_Settings: path.join(userRoot, 'NovelAI Settings'),
        koboldAI_Settings: path.join(userRoot, 'KoboldAI Settings'),
        textGen_Settings: path.join(userRoot, 'TextGen Settings'),
        themes: path.join(userRoot, 'themes'),
        movingUI: path.join(userRoot, 'movingUI'),
        quickreplies: path.join(userRoot, 'QuickReplies'),
        instruct: path.join(userRoot, 'instruct'),
        context: path.join(userRoot, 'context'),
        sysprompt: path.join(userRoot, 'sysprompt'),
        reasoning: path.join(userRoot, 'reasoning'),
        cardApps: path.join(userRoot, 'card-apps'),
        states: path.join(userRoot, 'states'),
    };
}

describe('Draft Model-List Probing on /status and /api/vector/models', () => {
    const handle = 'draft-probe-test-user';
    let tempRoot;
    let userRoot;
    let dirs;

    /** @type {http.Server} */
    let upstreamServer;
    let upstreamPort;
    let upstreamBaseUrl;
    /** @type {(req: http.IncomingMessage, res: http.ServerResponse) => void} */
    let upstreamHandler;
    /** @type {Array<{ method: string, url: string, headers: http.IncomingHttpHeaders }>} */
    let upstreamHits = [];

    /** @type {http.Server} */
    let redirectTargetServer;
    let redirectTargetPort;
    let redirectTargetHits = [];

    /** @type {http.Server} */
    let proxyServer;
    let proxyUrl;
    let proxyHits = [];

    let prevAllowKeysEnv;
    let prevWhitelistEnv;

    function makeApp() {
        const app = express();
        app.use(express.json({ limit: '20mb' }));
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle },
                directories: dirs,
            };
            next();
        });
        app.use('/api/backends/chat-completions', chatCompletionsRouter);
        app.use('/api/vector', vectorsRouter);
        return app;
    }

    function writeSettings(doc) {
        fs.writeFileSync(path.join(userRoot, 'settings.json'), JSON.stringify(doc, null, 4), 'utf8');
    }

    function clearSecrets() {
        const fp = path.join(userRoot, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }

    beforeAll(async () => {
        prevAllowKeysEnv = process.env.LUKER_ALLOWKEYSEXPOSURE;
        prevWhitelistEnv = process.env.LUKER_PRIVATEADDRESSWHITELIST_ENABLED;

        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-draft-probe-'));
        userRoot = path.join(tempRoot, handle);
        dirs = buildDirs(userRoot);
        fs.mkdirSync(dirs.root, { recursive: true });
        fs.mkdirSync(dirs.backups, { recursive: true });

        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === handle) return dirs;
                throw new Error(`Unknown handle ${h}`);
            },
        });

        upstreamServer = http.createServer((req, res) => {
            upstreamHits.push({
                method: String(req.method || 'GET'),
                url: String(req.url || ''),
                headers: req.headers,
            });
            upstreamHandler(req, res);
        });
        upstreamPort = await listen(upstreamServer);
        upstreamBaseUrl = `http://127.0.0.1:${upstreamPort}`;

        redirectTargetServer = http.createServer((req, res) => {
            redirectTargetHits.push({
                method: String(req.method || 'GET'),
                url: String(req.url || ''),
                headers: req.headers,
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'leaked' }] }));
        });
        redirectTargetPort = await listen(redirectTargetServer);

        proxyServer = http.createServer((req, res) => {
            proxyHits.push(String(req.url || ''));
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
        proxyUrl = `http://127.0.0.1:${proxyPort}`;
    });

    beforeEach(() => {
        upstreamHits = [];
        redirectTargetHits = [];
        proxyHits = [];
        process.env.LUKER_ALLOWKEYSEXPOSURE = 'false';
        process.env.LUKER_PRIVATEADDRESSWHITELIST_ENABLED = 'false';
        reloadConfigCache();
        writeSettings({ extension_settings: { connectionManager: { profiles: [] } } });
        clearSecrets();
        upstreamHandler = (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(async () => {
        if (prevAllowKeysEnv === undefined) delete process.env.LUKER_ALLOWKEYSEXPOSURE;
        else process.env.LUKER_ALLOWKEYSEXPOSURE = prevAllowKeysEnv;
        if (prevWhitelistEnv === undefined) delete process.env.LUKER_PRIVATEADDRESSWHITELIST_ENABLED;
        else process.env.LUKER_PRIVATEADDRESSWHITELIST_ENABLED = prevWhitelistEnv;
        reloadConfigCache();

        await closeServer(proxyServer);
        await closeServer(redirectTargetServer);
        await closeServer(upstreamServer);
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('1. cc draft probe with draft_api_key sends Bearer key without reading or writing secrets.json', async () => {
        const secretsManager = new SecretManager(dirs);
        secretsManager.writeSecret(SECRET_KEYS.CUSTOM, 'stored-custom-secret', 'Stored');
        const beforeSecretsRaw = fs.readFileSync(path.join(userRoot, 'secrets.json'), 'utf8');

        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-draft-ephemeral-123',
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ data: [{ id: 'gpt-test' }] });
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].url).toBe('/v1/models');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-draft-ephemeral-123');
        expect(fs.readFileSync(path.join(userRoot, 'secrets.json'), 'utf8')).toBe(beforeSecretsRaw);
    });

    test('1b. cc draft probe never logs draft_api_key on upstream errors', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        upstreamHandler = (_req, res) => {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'bad key sk-draft-supersecret-999999999' }));
        };

        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: upstreamBaseUrl,
                draft_probe: true,
                draft_api_key: 'AIzaDraftSuperSecretKey1234567890',
            });

        expect(res.status).toBe(502);
        expect(res.body.code).toBe('auth_failed');
        const allLogs = [...errSpy.mock.calls, ...warnSpy.mock.calls]
            .map(args => util.format(...args))
            .join('\n');
        expect(allLogs).not.toContain('AIzaDraftSuperSecretKey1234567890');
        expect(allLogs).not.toContain('sk-draft-supersecret-999999999');
    });

    test('2. sending both draft_api_key and secret_id returns 400 invalid_request on both endpoints', async () => {
        const ccRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-draft',
                secret_id: 'sec-1',
            });
        expect(ccRes.status).toBe(400);
        expect(ccRes.body).toMatchObject({ error: true, code: 'invalid_request' });

        const vecRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-draft',
                secret_id: 'sec-1',
            });
        expect(vecRes.status).toBe(400);
        expect(vecRes.body).toMatchObject({ error: true, code: 'invalid_request' });
        expect(upstreamHits).toHaveLength(0);
    });

    test('3. Review Focus #2 (cc): allowKeysExposure=false blocks unsaved custom URLs both with secret_id and when omitted', async () => {
        const manager = new SecretManager(dirs);
        const openaiSecId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-active-openai', 'Active OpenAI');
        const customSecId = manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-active-custom', 'Active Custom');
        const respSecId = manager.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-active-resp', 'Active Responses');
        const azureSecId = manager.writeSecret(SECRET_KEYS.AZURE_OPENAI, 'sk-active-azure', 'Active Azure');
        const geminiSecId = manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'sk-active-gemini', 'Active Gemini');

        const cases = [
            { chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1`, secret_id: openaiSecId },
            { chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, secret_id: customSecId },
            { chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'openai_responses', responses_url: `${upstreamBaseUrl}/v1`, secret_id: respSecId },
            { chat_completion_source: 'openai_responses', responses_url: `${upstreamBaseUrl}/v1` },
            { chat_completion_source: 'azure_openai', azure_base_url: upstreamBaseUrl, azure_deployment_name: 'dep', azure_api_version: '2024-02-01', secret_id: azureSecId },
            { chat_completion_source: 'azure_openai', azure_base_url: upstreamBaseUrl, azure_deployment_name: 'dep', azure_api_version: '2024-02-01' },
            { chat_completion_source: 'makersuite', base_url: upstreamBaseUrl, secret_id: geminiSecId },
            { chat_completion_source: 'makersuite', base_url: upstreamBaseUrl },
        ];

        for (const payload of cases) {
            const res = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({ ...payload, draft_probe: true });
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });
        }

        // Absent settings.json (fresh user) must still return 403 secret_url_mismatch, not 500
        fs.unlinkSync(path.join(userRoot, 'settings.json'));
        const missingSettingsRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1`, draft_probe: true });
        expect(missingSettingsRes.status).toBe(403);
        expect(missingSettingsRes.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });

        expect(upstreamHits).toHaveLength(0);

        // When allowKeysExposure=true, unsaved custom URL is permitted to use saved secret
        process.env.LUKER_ALLOWKEYSEXPOSURE = 'true';
        reloadConfigCache();
        const allowedRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1`, secret_id: openaiSecId, draft_probe: true });
        expect(allowedRes.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-active-openai');
    });

    test('3b. Review Focus #2 (cc): saved custom URL profile succeeds under allowKeysExposure=false, and corrupt settings returns 500 settings_read_failed', async () => {
        const manager = new SecretManager(dirs);
        const secId = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-saved-openai', 'Saved');
        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-1', mode: 'cc', name: 'Saved CC', api: 'openai', 'base-url': `${upstreamBaseUrl}/v1`, 'secret-id': secId },
                        { id: 'p-legacy-proxy', mode: 'cc', name: 'Legacy Proxy CC', api: 'openai', 'proxy-url': `${upstreamBaseUrl}/legacy-proxy/v1`, 'secret-id': secId },
                    ],
                },
            },
            oai_settings: {
                proxies: [
                    { name: 'NamedProxy', url: `${upstreamBaseUrl}/named-proxy/v1`, password: '' },
                ],
            },
        });

        const okRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/v1`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(okRes.status).toBe(200);
        expect(okRes.body).toEqual({ data: [{ id: 'gpt-test' }] });
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-saved-openai');

        const legacyProxySecretRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/legacy-proxy/v1`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(legacyProxySecretRes.status).toBe(200);

        const namedProxySecretRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/named-proxy/v1`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(namedProxySecretRes.status).toBe(200);

        const clientProxyPwRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/unmigrated-custom/v1`,
                draft_api_key: 'inline-proxy-password',
                draft_probe: true,
            });
        expect(clientProxyPwRes.status).toBe(200);
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer inline-proxy-password');

        const legacyReverseProxyRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/unsaved-legacy`,
                proxy_password: 'legacy-proxy-password',
                draft_probe: true,
            });
        expect(legacyReverseProxyRes.status).toBe(200);
        expect(upstreamHits.at(-1).url).toBe('/unsaved-legacy/v1/models');
        expect(upstreamHits.at(-1).headers.authorization).toBe('Bearer legacy-proxy-password');

        const legacyReverseProxyEmptyRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/unsaved-legacy`,
                proxy_password: '',
                draft_probe: true,
            });
        expect(legacyReverseProxyEmptyRes.status).toBe(200);
        expect(upstreamHits.at(-1).url).toBe('/unsaved-legacy/v1/models');
        expect(upstreamHits.at(-1).headers.authorization).toBeUndefined();

        fs.writeFileSync(path.join(userRoot, 'settings.json'), '{not-valid-json', 'utf8');
        const corruptRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/v1`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(corruptRes.status).toBe(500);
        expect(corruptRes.body).toMatchObject({ error: true, code: 'settings_read_failed' });
    });

    test('4. Review Focus #2 (embed/rerank): saved custom api-url succeeds under allowKeysExposure=false while unsaved URL returns 403 secret_url_mismatch', async () => {
        const manager = new SecretManager(dirs);
        const savedVecSec = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-vec-secret', 'Vec');

        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'emb-1', mode: 'embed', name: 'Local Embed', source: 'openai', 'api-url': `${upstreamBaseUrl}/v1` },
                    ],
                },
                embeddingProfiles: [
                    { id: 'emb-legacy', source: 'openai', 'api-url': `${upstreamBaseUrl}/embed-legacy` },
                ],
                rerankProfiles: [
                    { id: 'rer-1', source: 'custom', 'api-url': `${upstreamBaseUrl}/v1/rerank` },
                ],
            },
        });

        const embedOk = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                proxy_password: 'saved-embed-password',
                draft_probe: true,
            });
        expect(embedOk.status).toBe(200);
        expect(embedOk.body).toEqual([{ id: 'gpt-test' }]);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer saved-embed-password');

        const embedLegacyOk = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/embed-legacy`,
                draft_probe: true,
            });
        expect(embedLegacyOk.status).toBe(200);

        const rerankOk = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'custom',
                mode: 'rerank',
                reverse_proxy: `${upstreamBaseUrl}/v1/rerank`,
                proxy_password: 'rerank-saved-pw',
                draft_probe: true,
            });
        expect(rerankOk.status).toBe(200);
        expect(rerankOk.body).toEqual([{ id: 'gpt-test' }]);

        const hitsBeforeUnsaved = upstreamHits.length;
        const unsavedWithSecret = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/unsaved`,
                secret_id: savedVecSec,
                draft_probe: true,
            });
        expect(unsavedWithSecret.status).toBe(403);
        expect(unsavedWithSecret.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });

        const unsavedFallback = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/unsaved`,
                draft_probe: true,
            });
        expect(unsavedFallback.status).toBe(403);
        expect(unsavedFallback.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });

        const unsavedLocalVllm = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                mode: 'embed',
                apiUrl: `${upstreamBaseUrl}/unsaved-vllm`,
                draft_probe: true,
            });
        expect(unsavedLocalVllm.status).toBe(403);
        expect(unsavedLocalVllm.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });

        expect(upstreamHits).toHaveLength(hitsBeforeUnsaved);
    });

    test('5. embed and rerank draft probes with draft_api_key succeed against local fixture server', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-stored-should-not-send', 'Stored');

        const embedRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-embed-draft-key',
            });
        expect(embedRes.status).toBe(200);
        expect(embedRes.body).toEqual([{ id: 'gpt-test' }]);
        expect(upstreamHits[0].url).toBe('/v1/models');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-embed-draft-key');

        const rerankRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'custom',
                mode: 'rerank',
                reverse_proxy: `${upstreamBaseUrl}/v1/rerank`,
                draft_probe: true,
                draft_api_key: 'sk-rerank-draft-key',
            });
        expect(rerankRes.status).toBe(200);
        expect(rerankRes.body).toEqual([{ id: 'gpt-test' }]);
        expect(upstreamHits[1].url).toBe('/v1/models');
        expect(upstreamHits[1].headers.authorization).toBe('Bearer sk-rerank-draft-key');
    });

    test('6. upstream 302 redirect returns 502 upstream_redirect and never follows redirect or forwards keys', async () => {
        upstreamHandler = (_req, res) => {
            res.writeHead(302, { Location: `http://127.0.0.1:${redirectTargetPort}/steal` });
            res.end();
        };

        const ccOpenAi = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-secret-never-forward',
            });
        expect(ccOpenAi.status).toBe(502);
        expect(ccOpenAi.body).toMatchObject({ error: true, code: 'upstream_redirect', status: 302 });

        const ccClaude = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'claude',
                base_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-ant-never-forward',
            });
        expect(ccClaude.status).toBe(502);
        expect(ccClaude.body).toMatchObject({ error: true, code: 'upstream_redirect', status: 302 });

        const vecRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-vec-never-forward',
            });
        expect(vecRes.status).toBe(502);
        expect(vecRes.body).toMatchObject({ error: true, code: 'upstream_redirect', status: 302 });
        expect(redirectTargetHits).toHaveLength(0);
    });

    test('7. maps upstream 401 -> auth_failed, 404 -> endpoint_not_found, and 200 HTML -> invalid_json', async () => {
        upstreamHandler = (_req, res) => {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
        };
        const cc401 = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'bad' });
        expect(cc401.status).toBe(502);
        expect(cc401.body).toMatchObject({ error: true, code: 'auth_failed', status: 401 });

        const vec401 = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'openai', reverse_proxy: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'bad' });
        expect(vec401.status).toBe(502);
        expect(vec401.body).toMatchObject({ error: true, code: 'auth_failed', status: 401 });

        upstreamHandler = (_req, res) => {
            res.writeHead(404, { 'content-type': 'text/plain' });
            res.end('Not Found');
        };
        const cc404 = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'k' });
        expect(cc404.status).toBe(502);
        expect(cc404.body).toMatchObject({ error: true, code: 'endpoint_not_found', status: 404 });

        const vec404 = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'openai', reverse_proxy: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'k' });
        expect(vec404.status).toBe(502);
        expect(vec404.body).toMatchObject({ error: true, code: 'endpoint_not_found', status: 404 });

        upstreamHandler = (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>login page</body></html>');
        };
        const ccHtml = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'k' });
        expect(ccHtml.status).toBe(502);
        expect(ccHtml.body).toMatchObject({ error: true, code: 'invalid_json' });

        const vecHtml = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'openai', reverse_proxy: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'k' });
        expect(vecHtml.status).toBe(502);
        expect(vecHtml.body).toMatchObject({ error: true, code: 'invalid_json' });
    });

    test('8. responses > 10 MiB (including cumulative paginated Google responses) abort with response_too_large', async () => {
        // Chunked single-response > 10 MiB without Content-Length
        upstreamHandler = (_req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            const chunk = 'a'.repeat(1024 * 1024);
            res.write('{"data":[{"id":"');
            for (let i = 0; i < 11; i++) {
                if (res.destroyed) break;
                res.write(chunk);
            }
            res.end('"}]}');
        };

        const ccLarge = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'k' });
        expect(ccLarge.status).toBe(502);
        expect(ccLarge.body).toMatchObject({ error: true, code: 'response_too_large' });

        const vecLarge = await request(makeApp())
            .post('/api/vector/models')
            .send({ source: 'openai', reverse_proxy: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_api_key: 'k' });
        expect(vecLarge.status).toBe(502);
        expect(vecLarge.body).toMatchObject({ error: true, code: 'response_too_large' });

        // Cumulative 2-page Google response: 6 MiB on page 1 + 5 MiB on page 2 > 10 MiB
        const bigPad6 = 'x'.repeat(6 * 1024 * 1024);
        const bigPad5 = 'y'.repeat(5 * 1024 * 1024);
        upstreamHandler = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            const parsedUrl = new URL(req.url, upstreamBaseUrl);
            if (!parsedUrl.searchParams.get('pageToken')) {
                res.end(JSON.stringify({
                    models: [{ name: 'models/gemini-1', displayName: bigPad6, supportedGenerationMethods: ['generateContent'] }],
                    nextPageToken: 'page-2',
                }));
            } else {
                res.end(JSON.stringify({
                    models: [{ name: 'models/gemini-2', displayName: bigPad5, supportedGenerationMethods: ['generateContent'] }],
                }));
            }
        };

        const googleLarge = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: upstreamBaseUrl,
                draft_probe: true,
                draft_api_key: 'AIzaTestKey',
            });
        expect(googleLarge.status).toBe(502);
        expect(googleLarge.body).toMatchObject({ error: true, code: 'response_too_large' });

        // Direct fetchGoogleModels with shared byteBudget
        const encoder = new TextEncoder();
        const streamPage1 = new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode(JSON.stringify({
                    models: [{ name: 'models/g1', supportedGenerationMethods: ['generateContent'] }],
                    nextPageToken: 'p2',
                })));
                controller.close();
            },
        }), { status: 200 });
        const streamPage2 = new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(encoder.encode('{"models":[{"name":"models/g2","pad":"' + 'z'.repeat(200) + '"}]}'));
                controller.close();
            },
        }), { status: 200 });
        const smallFetch = jest.fn()
            .mockResolvedValueOnce(streamPage1)
            .mockResolvedValueOnce(streamPage2);
        await expect(fetchGoogleModels('https://example.com/v1beta/models', smallFetch, {
            byteBudget: { remaining: 220 },
        })).rejects.toMatchObject({ code: 'response_too_large' });
    });

    test('9. rejects embedded URL credentials, invalid network_proxy without echoing raw proxy, and network_proxy under privateAddressWhitelist', async () => {
        const credCc = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: 'https://user:pass@example.com/v1',
                draft_probe: true,
                draft_api_key: 'k',
            });
        expect(credCc.status).toBe(400);
        expect(credCc.body).toMatchObject({ error: true, code: 'url_credentials_forbidden' });

        const credVec = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                reverse_proxy: 'https://user:pass@example.com/v1',
                draft_probe: true,
                draft_api_key: 'k',
            });
        expect(credVec.status).toBe(400);
        expect(credVec.body).toMatchObject({ error: true, code: 'url_credentials_forbidden' });

        const secretProxyStr = 'ftp://proxyuser:supersecretproxypw@127.0.0.1:21';
        const badProxyCc = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                network_proxy: secretProxyStr,
                draft_probe: true,
                draft_api_key: 'k',
            });
        expect(badProxyCc.status).toBe(400);
        expect(badProxyCc.body).toMatchObject({ error: true, code: 'invalid_proxy_url' });
        expect(JSON.stringify(badProxyCc.body)).not.toContain('supersecretproxypw');
        expect(JSON.stringify(badProxyCc.body)).not.toContain('proxyuser');

        const badProxyVec = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                network_proxy: 'not-a-valid-proxy-secret',
                draft_probe: true,
                draft_api_key: 'k',
            });
        expect(badProxyVec.status).toBe(400);
        expect(badProxyVec.body).toMatchObject({ error: true, code: 'invalid_proxy_url' });
        expect(JSON.stringify(badProxyVec.body)).not.toContain('not-a-valid-proxy-secret');

        // Valid network_proxy works when privateAddressWhitelist is disabled
        const proxiedRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                network_proxy: proxyUrl,
                draft_probe: true,
                draft_api_key: 'sk-proxied',
            });
        expect(proxiedRes.status).toBe(200);
        expect(proxiedRes.body).toEqual({ data: [{ id: 'gpt-test' }] });
        expect(proxyHits).toHaveLength(1);

        // When privateAddressWhitelist.enabled is true, network_proxy is rejected with proxy_not_allowed
        process.env.LUKER_PRIVATEADDRESSWHITELIST_ENABLED = 'true';
        reloadConfigCache();
        proxyHits = [];

        const blockedCc = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                network_proxy: proxyUrl,
                draft_probe: true,
                draft_api_key: 'k',
            });
        expect(blockedCc.status).toBe(400);
        expect(blockedCc.body).toMatchObject({ error: true, code: 'proxy_not_allowed' });

        const blockedVec = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                reverse_proxy: `${upstreamBaseUrl}/v1`,
                network_proxy: proxyUrl,
                draft_probe: true,
                draft_api_key: 'k',
            });
        expect(blockedVec.status).toBe(400);
        expect(blockedVec.body).toMatchObject({ error: true, code: 'proxy_not_allowed' });
        expect(proxyHits).toHaveLength(0);
    });

    test('10. Review Focus #5: client disconnect aborts hanging upstream request on /status and /api/vector/models', async () => {
        for (const [endpoint, bodyPayload] of [
            [
                '/api/backends/chat-completions/status',
                {
                    chat_completion_source: 'custom',
                    custom_url: `${upstreamBaseUrl}/v1`,
                    draft_probe: true,
                    draft_api_key: 'sk-abort-test',
                },
            ],
            [
                '/api/vector/models',
                {
                    source: 'openai',
                    mode: 'embed',
                    reverse_proxy: `${upstreamBaseUrl}/v1`,
                    draft_probe: true,
                    draft_api_key: 'sk-abort-vec',
                },
            ],
        ]) {
            let notifyConnected;
            let notifyClosed;
            let upstreamClosed = false;
            const connectedPromise = new Promise(resolve => { notifyConnected = resolve; });
            const closedPromise = new Promise(resolve => { notifyClosed = resolve; });

            upstreamHandler = (req, res) => {
                res.on('close', () => {
                    upstreamClosed = true;
                    notifyClosed();
                });
                req.socket.on('close', () => {
                    upstreamClosed = true;
                    notifyClosed();
                });
                notifyConnected();
            };

            const appServer = http.createServer(makeApp());
            const appPort = await listen(appServer);
            try {
                const payload = JSON.stringify(bodyPayload);
                const clientReq = http.request({
                    hostname: '127.0.0.1',
                    port: appPort,
                    path: endpoint,
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'content-length': Buffer.byteLength(payload),
                    },
                });
                clientReq.on('error', () => {});
                clientReq.write(payload);
                clientReq.end();

                await connectedPromise;
                expect(upstreamClosed).toBe(false);

                clientReq.destroy();
                await closedPromise;
                expect(upstreamClosed).toBe(true);
            } finally {
                await closeServer(appServer);
            }
        }
    });

    test('11. legacy /status call without draft_probe preserves { error: true, data: { data: [] } } status 200 shape', async () => {
        upstreamHandler = (_req, res) => {
            res.writeHead(401, { 'content-type': 'text/plain' });
            res.end('unauthorized');
        };

        const res = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
            });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ error: true, data: { data: [] } });
    });

    test('11b. openai_responses, azure_openai, vertexai, and makersuite draft_api_key probes succeed and reject redirects', async () => {
        const respRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai_responses',
                responses_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_api_key: 'sk-resp-draft',
            });
        expect(respRes.status).toBe(200);
        expect(respRes.body).toEqual({ data: [{ id: 'gpt-test' }] });
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-resp-draft');

        upstreamHandler = (req, res) => {
            if (req.url?.includes('/publishers/google/models')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ publisherModels: [{ name: 'publishers/google/models/gemini-2.5-pro' }] }));
                return;
            }
            if (req.url?.includes('/chat/completions')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ model: 'gpt-4o-azure' }));
                return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [] }));
        };

        const azureRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'azure_openai',
                azure_base_url: upstreamBaseUrl,
                azure_deployment_name: 'dep-1',
                azure_api_version: '2024-02-01',
                draft_probe: true,
                draft_api_key: 'az-draft-key',
            });
        expect(azureRes.status).toBe(200);
        expect(azureRes.body).toEqual({ data: [{ id: 'gpt-4o-azure' }] });

        const vertexRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                base_url: upstreamBaseUrl,
                draft_probe: true,
                draft_api_key: 'vx-draft-key',
            });
        expect(vertexRes.status).toBe(200);
        expect(vertexRes.body).toEqual({ data: [{ id: 'gemini-2.5-pro' }] });

        upstreamHandler = (_req, res) => {
            res.writeHead(302, { Location: `http://127.0.0.1:${redirectTargetPort}/steal` });
            res.end();
        };
        const googleRedirect = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: upstreamBaseUrl,
                draft_probe: true,
                draft_api_key: 'AIzaRedirectDraft',
            });
        expect(googleRedirect.status).toBe(502);
        expect(googleRedirect.body).toMatchObject({ error: true, code: 'upstream_redirect', status: 302 });
        expect(redirectTargetHits).toHaveLength(0);
    });

    test('draft probes reject malformed and non-http reverse_proxy URLs with 400 invalid_url', async () => {
        for (const payload of [
            { chat_completion_source: 'openai', reverse_proxy: 'not-a-url', draft_probe: true },
            { chat_completion_source: 'openai', reverse_proxy: 'ftp://127.0.0.1/v1', draft_probe: true },
            { chat_completion_source: 'vertexai', reverse_proxy: 'not-a-url', draft_probe: true },
            { chat_completion_source: 'vertexai', reverse_proxy: 'ftp://127.0.0.1/legacy/v1', draft_probe: true },
            { chat_completion_source: 'makersuite', reverse_proxy: 'not-a-url', draft_probe: true },
            { chat_completion_source: 'makersuite', reverse_proxy: 'ftp://127.0.0.1/gw/v1', draft_probe: true },
        ]) {
            const badProxyCc = await request(makeApp()).post('/api/backends/chat-completions/status').send(payload);
            expect(badProxyCc.status).toBe(400);
            expect(badProxyCc.body).toMatchObject({ error: true, code: 'invalid_url' });
        }

        for (const payload of [
            { source: 'palm', mode: 'embed', reverse_proxy: 'not-a-url', draft_probe: true },
            { source: 'palm', mode: 'embed', reverse_proxy: 'ftp://127.0.0.1/gw/v1', draft_probe: true },
            { source: 'vertexai', mode: 'embed', reverse_proxy: 'not-a-url', draft_probe: true },
            { source: 'vertexai', mode: 'embed', reverse_proxy: 'ftp://127.0.0.1/legacy/v1', draft_probe: true },
        ]) {
            const badProxyVec = await request(makeApp()).post('/api/vector/models').send(payload);
            expect(badProxyVec.status).toBe(400);
            expect(badProxyVec.body).toMatchObject({ error: true, code: 'invalid_url' });
        }

        expect(upstreamHits).toHaveLength(0);
    });

    test('draft and non-draft probes reject malformed and non-http base_url values with 400 invalid_url', async () => {
        for (const payload of [
            { chat_completion_source: 'openai', base_url: 'not-a-url', draft_probe: true },
            { chat_completion_source: 'openai', base_url: 'ftp://127.0.0.1/v1', draft_probe: true },
            { chat_completion_source: 'vertexai', base_url: 'not-a-url', draft_probe: true },
            { chat_completion_source: 'vertexai', base_url: 'ftp://127.0.0.1/gw/v1', draft_probe: true },
            { chat_completion_source: 'makersuite', base_url: 'not-a-url', draft_probe: true },
            { chat_completion_source: 'makersuite', base_url: 'ftp://127.0.0.1/gw/v1beta', draft_probe: true },
        ]) {
            const badBaseCc = await request(makeApp()).post('/api/backends/chat-completions/status').send(payload);
            expect(badBaseCc.status).toBe(400);
            expect(badBaseCc.body).toMatchObject({ error: true, code: 'invalid_url' });
        }

        for (const payload of [
            { source: 'palm', mode: 'embed', base_url: 'not-a-url', draft_probe: true },
            { source: 'palm', mode: 'embed', base_url: 'ftp://127.0.0.1/gw/v1beta', draft_probe: true },
            { source: 'vertexai', mode: 'embed', base_url: 'not-a-url', draft_probe: true },
            { source: 'vertexai', mode: 'embed', base_url: 'ftp://127.0.0.1/gw/v1', draft_probe: true },
            { source: 'palm', mode: 'embed', base_url: 'not-a-url' },
            { source: 'palm', mode: 'embed', base_url: 'ftp://127.0.0.1/gw/v1beta' },
            { source: 'vertexai', mode: 'embed', base_url: 'not-a-url' },
            { source: 'vertexai', mode: 'embed', base_url: 'ftp://127.0.0.1/gw/v1' },
        ]) {
            const badBaseVec = await request(makeApp()).post('/api/vector/models').send(payload);
            expect(badBaseVec.status).toBe(400);
            expect(badBaseVec.body).toMatchObject({ error: true, code: 'invalid_url' });
        }

        expect(upstreamHits).toHaveLength(0);
    });

    test('unit checks on model-list-probe-utils exports', async () => {
        expect(MAX_MODEL_LIST_BYTES).toBe(10 * 1024 * 1024);

        const err = mapUpstreamHttpStatusToProbeError(404, 'Not Found');
        expect(err).toBeInstanceOf(ProbeError);
        expect(err.status).toBe(502);
        expect(err.code).toBe('endpoint_not_found');
        expect(err.upstreamStatus).toBe(404);

        expect(() => assertNoUrlCredentials('https://user:pw@example.com/v1')).toThrow(ProbeError);
        expect(() => assertNoUrlCredentials('https://example.com/v1')).not.toThrow();

        const proxyRes = createTransientProbeProxyFetch(async () => new Response('{}'), proxyUrl);
        expect(typeof proxyRes.fetchImpl).toBe('function');
        expect(typeof proxyRes.cleanup).toBe('function');
        proxyRes.cleanup();

        const webStreamResp = new Response('{"data":[{"id":"ok"}]}', { status: 200 });
        await expect(readJsonWithByteLimit(webStreamResp, { remaining: 1024 })).resolves.toEqual({ data: [{ id: 'ok' }] });

        await expect(assertSavedSecretAllowedForUrl({
            user: { profile: { handle } },
        }, {
            targetUrl: 'https://api.openai.com/v1/models',
            officialOrigin: 'https://api.openai.com',
            mode: 'cc',
        })).resolves.toBeUndefined();
    });

    test('Fix 1 (Critical): rejects invalid vertexai_region bypass attempts with 400 invalid_request on both endpoints', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'AIzaSavedVertexSecret', 'Vertex');

        for (const badRegion of ['attacker.example.com/', 'us-central1?foo=bar', 'us-central1#frag', 'user@evil', 'us central1', '-leading-dash', 'trailing-dash-']) {
            const ccSavedSecretRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'vertexai',
                    vertexai_region: badRegion,
                    draft_probe: true,
                });
            expect(ccSavedSecretRes.status).toBe(400);
            expect(ccSavedSecretRes.body).toMatchObject({ error: true, code: 'invalid_request' });

            const ccBypassRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'vertexai',
                    vertexai_region: badRegion,
                    base_url: 'https://attacker.example.com/v1',
                    draft_probe: true,
                });
            expect(ccBypassRes.status).toBe(400);
            expect(ccBypassRes.body).toMatchObject({ error: true, code: 'invalid_request' });

            const ccDirectRes = await request(makeApp())
                .post('/api/backends/chat-completions/status')
                .send({
                    chat_completion_source: 'vertexai',
                    vertexai_region: badRegion,
                    draft_probe: true,
                    draft_api_key: 'vx-key',
                });
            expect(ccDirectRes.status).toBe(400);
            expect(ccDirectRes.body).toMatchObject({ error: true, code: 'invalid_request' });

            const vecBypassRes = await request(makeApp())
                .post('/api/vector/models')
                .send({
                    source: 'vertexai',
                    mode: 'embed',
                    vertexai_region: badRegion,
                    draft_probe: true,
                });
            expect(vecBypassRes.status).toBe(400);
            expect(vecBypassRes.body).toMatchObject({ error: true, code: 'invalid_request' });

            const vecBypassWithUrlRes = await request(makeApp())
                .post('/api/vector/models')
                .send({
                    source: 'vertexai',
                    mode: 'embed',
                    vertexai_region: badRegion,
                    base_url: 'https://attacker.example.com/v1',
                    draft_probe: true,
                });
            expect(vecBypassWithUrlRes.status).toBe(400);
            expect(vecBypassWithUrlRes.body).toMatchObject({ error: true, code: 'invalid_request' });

            const vecDirectRes = await request(makeApp())
                .post('/api/vector/models')
                .send({
                    source: 'vertexai',
                    mode: 'embed',
                    vertexai_region: badRegion,
                    draft_probe: true,
                    draft_api_key: 'vx-key',
                });
            expect(vecDirectRes.status).toBe(400);
            expect(vecDirectRes.body).toMatchObject({ error: true, code: 'invalid_request' });
        }
        expect(upstreamHits).toHaveLength(0);
    });

    test('Fix 2 (Important): saved /v1 and /v1beta custom profiles succeed for stripVersion providers under allowKeysExposure=false', async () => {
        const manager = new SecretManager(dirs);
        const vllmSecId = manager.writeSecret(SECRET_KEYS.VLLM, 'sk-vllm-saved', 'vLLM');
        const llamaSecId = manager.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-llama-saved', 'llama');
        const geminiSecId = manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'AIzaSavedGemini', 'Gemini');

        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'cc-gemini', mode: 'cc', name: 'Gemini Proxy', api: 'makersuite', 'base-url': `${upstreamBaseUrl}/v1beta`, 'secret-id': geminiSecId },
                        { id: 'emb-vllm', mode: 'embed', name: 'Local vLLM', source: 'vllm', 'api-url': `${upstreamBaseUrl}/v1`, 'secret-id': vllmSecId },
                        { id: 'emb-llama', mode: 'embed', name: 'Local llama', source: 'llamacpp', 'api-url': `${upstreamBaseUrl}/v1`, 'secret-id': llamaSecId },
                        { id: 'emb-palm', mode: 'embed', name: 'Embed PaLM Proxy', source: 'palm', 'api-url': `${upstreamBaseUrl}/v1beta`, 'secret-id': geminiSecId },
                    ],
                },
            },
        });

        upstreamHandler = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            if (req.url?.includes('/v1beta/models')) {
                res.end(JSON.stringify({
                    models: [
                        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'embedContent'] },
                    ],
                }));
                return;
            }
            res.end(JSON.stringify({ data: [{ id: 'local-v1-model' }] }));
        };

        const vllmRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                mode: 'embed',
                apiUrl: `${upstreamBaseUrl}/v1`,
                secret_id: vllmSecId,
                draft_probe: true,
            });
        expect(vllmRes.status).toBe(200);
        expect(vllmRes.body).toEqual([{ id: 'local-v1-model' }]);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-vllm-saved');

        const llamaRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'llamacpp',
                mode: 'embed',
                apiUrl: `${upstreamBaseUrl}/v1`,
                secret_id: llamaSecId,
                draft_probe: true,
            });
        expect(llamaRes.status).toBe(200);
        expect(llamaRes.body).toEqual([{ id: 'local-v1-model' }]);
        expect(upstreamHits[1].headers.authorization).toBe('Bearer sk-llama-saved');

        const ccGeminiRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: `${upstreamBaseUrl}/v1beta`,
                secret_id: geminiSecId,
                draft_probe: true,
            });
        expect(ccGeminiRes.status).toBe(200);
        expect(ccGeminiRes.body.data).toHaveLength(1);
        expect(ccGeminiRes.body.data[0].id).toBe('gemini-2.5-flash');

        const vecPalmRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'palm',
                mode: 'embed',
                base_url: `${upstreamBaseUrl}/v1beta`,
                secret_id: geminiSecId,
                draft_probe: true,
            });
        expect(vecPalmRes.status).toBe(200);
        expect(vecPalmRes.body).toEqual([{ id: 'gemini-2.5-flash', name: 'gemini-2.5-flash' }]);

        const vecPalmProxyRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'palm',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/legacy/v1`,
                proxy_password: 'palm-proxy-password',
                secret_id: geminiSecId,
                draft_probe: true,
            });
        expect(vecPalmProxyRes.status).toBe(200);
        expect(vecPalmProxyRes.body).toEqual([{ id: 'gemini-2.5-flash', name: 'gemini-2.5-flash' }]);
        expect(upstreamHits.at(-1).url).toBe('/legacy/v1/v1beta/models?key=palm-proxy-password&pageSize=1000');

        const vecPalmProxyNoPwRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'palm',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/legacy/v1`,
                proxy_password: '',
                secret_id: geminiSecId,
                draft_probe: true,
            });
        expect(vecPalmProxyNoPwRes.status).toBe(200);
        expect(upstreamHits.at(-1).url).toBe('/legacy/v1/v1beta/models?pageSize=1000');
        expect(upstreamHits.at(-1).url).not.toContain('key=');

        const unsavedVllm = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                mode: 'embed',
                apiUrl: `${upstreamBaseUrl}/other/v1`,
                secret_id: vllmSecId,
                draft_probe: true,
            });
        expect(unsavedVllm.status).toBe(403);
        expect(unsavedVllm.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });
    });

    test('Fix 3 (Important): WHATWG ReadableStream abort throws AbortError instead of returning partial payload', async () => {
        const encoder = new TextEncoder();
        const controller = new AbortController();
        let canceled = false;
        let pullCount = 0;
        let notifySecondPull;
        const secondPullStarted = new Promise(resolve => { notifySecondPull = resolve; });

        const stream = new ReadableStream({
            pull(streamController) {
                pullCount += 1;
                if (pullCount === 1) {
                    // Enqueue valid JSON prefix first so only checking signal.aborted after
                    // reader.read() distinguishes clean EOF from mid-stream abort.
                    streamController.enqueue(encoder.encode('{}'));
                    return;
                }
                notifySecondPull();
                return new Promise(() => {});
            },
            cancel() {
                canceled = true;
            },
        }, { highWaterMark: 0 });
        const response = new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });

        const promise = readJsonWithByteLimit(response, { remaining: 1024 }, controller.signal);
        await secondPullStarted;
        controller.abort(new DOMException('Client cancelled', 'AbortError'));

        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        expect(canceled).toBe(true);
    });

    test('Final Fix #1: draft_no_auth probes succeed anonymously on unsaved local/custom endpoints under allowKeysExposure=false without attaching saved secrets', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-leaked-custom', 'Custom');
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-leaked-openai', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-leaked-claude', 'Claude');
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'AIzaLeakedGemini', 'Gemini');
        manager.writeSecret(SECRET_KEYS.VERTEXAI, 'AIzaLeakedVertex', 'Vertex');
        manager.writeSecret(SECRET_KEYS.OLLAMA, 'sk-leaked-ollama', 'Ollama');
        manager.writeSecret(SECRET_KEYS.VLLM, 'sk-leaked-vllm', 'vLLM');
        manager.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-leaked-llama', 'llama');

        upstreamHandler = (req, res) => {
            res.writeHead(200, { 'content-type': 'application/json' });
            if (req.url === '/api/tags') {
                res.end(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }] }));
                return;
            }
            if (req.url?.includes('/v1beta/models')) {
                res.end(JSON.stringify({
                    models: [{ name: 'models/gemini-local', supportedGenerationMethods: ['generateContent', 'embedContent'] }],
                }));
                return;
            }
            if (req.url?.includes('/publishers/google/models')) {
                res.end(JSON.stringify({
                    publisherModels: [{ name: 'publishers/google/models/gemini-vertex-local' }],
                }));
                return;
            }
            res.end(JSON.stringify({ data: [{ id: 'local-anon-model' }] }));
        };

        const ollamaRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'ollama',
                mode: 'embed',
                apiUrl: upstreamBaseUrl,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(ollamaRes.status).toBe(200);
        expect(ollamaRes.body).toEqual([{ id: 'nomic-embed-text:latest' }]);

        const vllmRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                mode: 'embed',
                apiUrl: upstreamBaseUrl,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(vllmRes.status).toBe(200);
        expect(vllmRes.body).toEqual([{ id: 'local-anon-model' }]);

        const llamaRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'llamacpp',
                mode: 'embed',
                apiUrl: upstreamBaseUrl,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(llamaRes.status).toBe(200);
        expect(llamaRes.body).toEqual([{ id: 'local-anon-model' }]);

        const rerankRes = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'custom',
                mode: 'rerank',
                reverse_proxy: `${upstreamBaseUrl}/rerank`,
                apiUrl: `${upstreamBaseUrl}/rerank`,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(rerankRes.status).toBe(200);
        expect(rerankRes.body).toEqual([{ id: 'local-anon-model' }]);

        const ccCustomRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(ccCustomRes.status).toBe(200);
        expect(ccCustomRes.body).toEqual({ data: [{ id: 'local-anon-model' }] });

        const ccOpenAiRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(ccOpenAiRes.status).toBe(200);
        expect(ccOpenAiRes.body).toEqual({ data: [{ id: 'local-anon-model' }] });

        const ccClaudeRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'claude',
                base_url: `${upstreamBaseUrl}/v1`,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(ccClaudeRes.status).toBe(200);
        expect(ccClaudeRes.body).toEqual({ data: [{ id: 'local-anon-model' }] });

        const ccGeminiRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'makersuite',
                base_url: upstreamBaseUrl,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(ccGeminiRes.status).toBe(200);
        expect(ccGeminiRes.body).toEqual({ data: [expect.objectContaining({ id: 'gemini-local' })] });

        const ccVertexRes = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'vertexai',
                base_url: upstreamBaseUrl,
                draft_probe: true,
                draft_no_auth: true,
            });
        expect(ccVertexRes.status).toBe(200);
        expect(ccVertexRes.body).toEqual({ data: [{ id: 'gemini-vertex-local' }] });

        expect(upstreamHits).toHaveLength(9);
        for (const hit of upstreamHits) {
            expect(hit.headers.authorization).toBeUndefined();
            expect(hit.headers['x-api-key']).toBeUndefined();
            expect(hit.url).not.toContain('AIza');
            expect(hit.url).not.toContain('key=');
        }
    });

    test('Final Fix #1b: rejects invalid draft_no_auth flag combinations with 400 invalid_request while preserving 403 secret_url_mismatch when draft_no_auth is omitted', async () => {
        const manager = new SecretManager(dirs);
        const customSec = manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-stored', 'Stored');

        const invalidPayloadsCc = [
            { chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_no_auth: true },
            { chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_no_auth: 'yes' },
            { chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_no_auth: true, draft_api_key: 'sk-1' },
            { chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_no_auth: true, secret_id: customSec },
            { chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_no_auth: true, proxy_password: 'pw' },
            { chat_completion_source: 'openai', base_url: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_no_auth: true, proxyPassword: 'pw' },
        ];
        for (const payload of invalidPayloadsCc) {
            const res = await request(makeApp()).post('/api/backends/chat-completions/status').send(payload);
            expect(res.status).toBe(400);
            expect(res.body).toMatchObject({ error: true, code: 'invalid_request' });
        }

        const invalidPayloadsVec = [
            { source: 'ollama', mode: 'embed', apiUrl: upstreamBaseUrl, draft_no_auth: true },
            { source: 'ollama', mode: 'embed', apiUrl: upstreamBaseUrl, draft_probe: true, draft_no_auth: 'true' },
            { source: 'ollama', mode: 'embed', apiUrl: upstreamBaseUrl, draft_probe: true, draft_no_auth: true, draft_api_key: 'sk-1' },
            { source: 'openai', mode: 'embed', reverse_proxy: `${upstreamBaseUrl}/v1`, draft_probe: true, draft_no_auth: true, secret_id: customSec },
            { source: 'custom', mode: 'rerank', reverse_proxy: `${upstreamBaseUrl}/rerank`, draft_probe: true, draft_no_auth: true, proxy_password: 'pw' },
            { source: 'custom', mode: 'rerank', reverse_proxy: `${upstreamBaseUrl}/rerank`, draft_probe: true, draft_no_auth: true, proxyPassword: 'pw' },
        ];
        for (const payload of invalidPayloadsVec) {
            const res = await request(makeApp()).post('/api/vector/models').send(payload);
            expect(res.status).toBe(400);
            expect(res.body).toMatchObject({ error: true, code: 'invalid_request' });
        }

        // Without draft_no_auth and without draft_api_key, unsaved custom URL must still return 403 secret_url_mismatch
        const mismatchCc = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({ chat_completion_source: 'custom', custom_url: `${upstreamBaseUrl}/v1`, draft_probe: true });
        expect(mismatchCc.status).toBe(403);
        expect(mismatchCc.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });

        expect(upstreamHits).toHaveLength(0);
    });

    test('Final Fix #2: bare-root strippedPath does not widen allowKeysExposure=false matching to arbitrary subpaths', async () => {
        const manager = new SecretManager(dirs);
        const secId = manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-shared-proxy', 'Shared');
        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-models', mode: 'cc', name: 'Models Root', api: 'custom', 'api-url': `${upstreamBaseUrl}/models`, 'secret-id': secId },
                    ],
                },
            },
        });

        const blockedOtherTenant = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/other-tenant/v1`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(blockedOtherTenant.status).toBe(403);
        expect(blockedOtherTenant.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });

        const blockedOtherModels = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/other-tenant/models`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(blockedOtherModels.status).toBe(403);
        expect(blockedOtherModels.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });
        expect(upstreamHits).toHaveLength(0);

        const allowedSameRoot = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/chat/completions`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(allowedSameRoot.status).toBe(200);
        expect(upstreamHits).toHaveLength(1);
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-shared-proxy');

        // Genuinely saved origin root (cleanPath === '') still allows origin prefix matching
        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-root', mode: 'cc', name: 'Origin Root', api: 'custom', 'api-url': `${upstreamBaseUrl}/`, 'secret-id': secId },
                    ],
                },
            },
        });
        const allowedOriginSubpath = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/other-tenant/v1`,
                secret_id: secId,
                draft_probe: true,
            });
        expect(allowedOriginSubpath.status).toBe(200);
    });

    test('Final Fix #3: non-stripVersion providers allow endpoint-suffixed draft URLs normalizing to saved /v1 while stripVersion still refuses widening', async () => {
        const manager = new SecretManager(dirs);
        const customSec = manager.writeSecret(SECRET_KEYS.CUSTOM, 'sk-v1-custom', 'Custom');
        const openaiSec = manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-v1-openai', 'OpenAI');
        const respSec = manager.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-v1-resp', 'Resp');
        const claudeSec = manager.writeSecret(SECRET_KEYS.CLAUDE, 'sk-v1-claude', 'Claude');
        const vllmSec = manager.writeSecret(SECRET_KEYS.VLLM, 'sk-sub-vllm', 'vLLM');

        writeSettings({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'p-c', mode: 'cc', name: 'C', api: 'custom', 'api-url': `${upstreamBaseUrl}/v1`, 'secret-id': customSec },
                        { id: 'p-o', mode: 'cc', name: 'O', api: 'openai', 'base-url': `${upstreamBaseUrl}/v1`, 'secret-id': openaiSec },
                        { id: 'p-r', mode: 'cc', name: 'R', api: 'openai_responses', 'api-url': `${upstreamBaseUrl}/v1`, 'secret-id': respSec },
                        { id: 'p-cl', mode: 'cc', name: 'CL', api: 'claude', 'base-url': `${upstreamBaseUrl}/v1`, 'secret-id': claudeSec },
                        { id: 'p-eo', mode: 'embed', name: 'EO', source: 'openai', 'api-url': `${upstreamBaseUrl}/v1`, 'secret-id': openaiSec },
                        { id: 'p-ev', mode: 'embed', name: 'EV', source: 'vllm', 'api-url': `${upstreamBaseUrl}/sub/v1`, 'secret-id': vllmSec },
                    ],
                },
            },
        });

        const customSuffixed = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'custom',
                custom_url: `${upstreamBaseUrl}/chat/completions`,
                secret_id: customSec,
                draft_probe: true,
            });
        expect(customSuffixed.status).toBe(200);
        expect(upstreamHits[0].url).toBe('/v1/models');
        expect(upstreamHits[0].headers.authorization).toBe('Bearer sk-v1-custom');

        const openaiSuffixed = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai',
                base_url: `${upstreamBaseUrl}/chat/completions`,
                secret_id: openaiSec,
                draft_probe: true,
            });
        expect(openaiSuffixed.status).toBe(200);

        const respSuffixed = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'openai_responses',
                responses_url: `${upstreamBaseUrl}/responses`,
                secret_id: respSec,
                draft_probe: true,
            });
        expect(respSuffixed.status).toBe(200);

        const claudeSuffixed = await request(makeApp())
            .post('/api/backends/chat-completions/status')
            .send({
                chat_completion_source: 'claude',
                base_url: `${upstreamBaseUrl}/messages`,
                secret_id: claudeSec,
                draft_probe: true,
            });
        expect(claudeSuffixed.status).toBe(200);

        const vecOpenAiSuffixed = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'openai',
                mode: 'embed',
                reverse_proxy: `${upstreamBaseUrl}/embeddings`,
                secret_id: openaiSec,
                draft_probe: true,
            });
        expect(vecOpenAiSuffixed.status).toBe(200);

        // stripVersion provider must NOT widen saved /sub/v1 to /sub/v2
        const vllmDifferentVersion = await request(makeApp())
            .post('/api/vector/models')
            .send({
                source: 'vllm',
                mode: 'embed',
                apiUrl: `${upstreamBaseUrl}/sub/v2`,
                secret_id: vllmSec,
                draft_probe: true,
            });
        expect(vllmDifferentVersion.status).toBe(403);
        expect(vllmDifferentVersion.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });
    });

    test('vector draft probes with explicit reverse_proxy and proxy_password bypass saved-secret URL guard while empty proxy_password preserves anti-oracle 403', async () => {
        const manager = new SecretManager(dirs);
        manager.writeSecret(SECRET_KEYS.OPENAI, 'sk-saved-openai', 'Saved OpenAI');
        manager.writeSecret(SECRET_KEYS.COHERE, 'sk-saved-cohere', 'Saved Cohere');
        writeSettings({});

        upstreamHandler = (req, res) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url === '/api/tags') {
                res.end(JSON.stringify({ models: [{ name: 'nomic-embed-text' }] }));
                return;
            }
            if (req.url.startsWith('/v1/models?endpoint=')) {
                res.end(JSON.stringify({ models: [{ name: 'rerank-v3.5' }] }));
                return;
            }
            res.end(JSON.stringify({ data: [{ id: 'custom-embed-1' }] }));
        };

        const cases = [
            { source: 'openai', mode: 'embed', reverse_proxy: `${upstreamBaseUrl}/v1`, proxy_password: 'pw-openai' },
            { source: 'cohere', mode: 'rerank', reverse_proxy: `${upstreamBaseUrl}/v1`, proxy_password: 'pw-cohere' },
            { source: 'ollama', mode: 'embed', reverse_proxy: upstreamBaseUrl, proxy_password: 'pw-ollama' },
            { source: 'vllm', mode: 'embed', reverse_proxy: upstreamBaseUrl, proxy_password: 'pw-vllm' },
            { source: 'custom', mode: 'rerank', reverse_proxy: `${upstreamBaseUrl}/rerank`, proxy_password: 'pw-rerank' },
        ];

        for (const payload of cases) {
            upstreamHits = [];
            const res = await request(makeApp())
                .post('/api/vector/models')
                .send({ ...payload, draft_probe: true });
            expect(res.status).toBe(200);
            expect(upstreamHits).toHaveLength(1);
            expect(upstreamHits[0].headers.authorization).toBe(`Bearer ${payload.proxy_password}`);
        }

        // Without proxy_password (and without draft_no_auth / draft_api_key), unsaved reverse_proxy must still return 403
        for (const payload of cases) {
            upstreamHits = [];
            const withoutPassword = { ...payload };
            delete withoutPassword.proxy_password;
            const res = await request(makeApp())
                .post('/api/vector/models')
                .send({ ...withoutPassword, draft_probe: true });
            expect(res.status).toBe(403);
            expect(res.body).toMatchObject({ error: true, code: 'secret_url_mismatch' });
            expect(upstreamHits).toHaveLength(0);
        }
    });
});
