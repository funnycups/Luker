// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SECRET_KEYS, SecretManager } from '../../src/secrets/manager.js';
import { initStorage } from '../../src/storage/index.js';
import { getUntrustedRequestAgent } from '../../src/private-request-filter.js';

const fetchMock = jest.fn();

jest.unstable_mockModule('../../src/net/fetch.js', () => ({
    default: (...args) => fetchMock(...args),
}));

const realProbeUtils = await import('../../src/endpoints/backends/model-list-probe-utils.js');
jest.unstable_mockModule('../../src/endpoints/backends/model-list-probe-utils.js', () => ({
    ...realProbeUtils,
    abortableDelay: async (_ms, signal) => {
        if (signal?.aborted) {
            throw realProbeUtils.createAbortError(signal.reason);
        }
    },
}));

jest.unstable_mockModule('../../src/util.js', async () => {
    const [
        terminal,
        primitives,
        paths,
        zip,
        yamlMod,
        lanNetwork,
        toolSchemas,
        cache,
        config,
        fsMod,
        httpMod,
        version,
        updateCheck,
    ] = await Promise.all([
        import('../../src/util/terminal.js'),
        import('../../src/util/primitives.js'),
        import('../../src/util/paths.js'),
        import('../../src/util/zip.js'),
        import('../../src/util/yaml.js'),
        import('../../src/util/lan-network.js'),
        import('../../src/util/tool-schemas.js'),
        import('../../src/util/cache.js'),
        import('../../src/util/config.js'),
        import('../../src/util/fs.js'),
        import('../../src/util/http.js'),
        import('../../src/util/version.js'),
        import('../../src/util/update-check.js'),
    ]);
    return {
        ...terminal,
        ...primitives,
        ...paths,
        ...zip,
        ...yamlMod,
        ...lanNetwork,
        ...toolSchemas,
        ...cache,
        ...config,
        ...fsMod,
        ...httpMod,
        ...version,
        ...updateCheck,
        delay: async () => {},
    };
});

const { router: openaiRouter } = await import('../../src/endpoints/openai.js');
const { router: googleRouter } = await import('../../src/endpoints/google.js');
const { router: sdRouter } = await import('../../src/endpoints/stable-diffusion.js');
const { router: textCompletionsRouter } = await import('../../src/endpoints/backends/text-completions.js');

const TEST_HANDLE = 'video-endpoints-test-user';

function jsonRes(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function bytesRes(buf, status = 200) {
    return new Response(buf, {
        status,
        headers: { 'content-type': 'video/mp4' },
    });
}

function invokeExpressRouter(router, method, routePath, body, { directories, socket } = {}) {
    return new Promise((resolve, reject) => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { profile: { handle: TEST_HANDLE }, directories };
            if (socket) {
                Object.defineProperty(req, 'socket', { value: socket, configurable: true });
            }
            next();
        });
        app.use(router);

        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', async () => {
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            try {
                const res = await globalThis.fetch(`http://127.0.0.1:${port}${routePath}`, {
                    method,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                const text = await res.text();
                let json = null;
                try { json = JSON.parse(text); } catch { /* plain text */ }
                resolve({ status: res.status, text, json });
            } catch (err) {
                reject(err);
            } finally {
                server.close();
            }
        });
    });
}

describe('video generation socket preservation and custom endpoint routing + text-completions additional headers', () => {
    let tmpRoot;
    let directories;
    let secretIds;

    beforeAll(async () => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-w1f-endpoints-'));
        directories = { root: tmpRoot, backups: path.join(tmpRoot, 'backups') };
        fs.mkdirSync(directories.backups, { recursive: true });
        await initStorage({
            mode: 'fs',
            directoriesByHandle: (h) => {
                if (h === TEST_HANDLE) return directories;
                throw new Error(`Unknown handle ${h}`);
            },
        });
        fs.writeFileSync(path.join(tmpRoot, 'settings.json'), JSON.stringify({
            extension_settings: {
                connectionManager: {
                    profiles: [
                        { id: 'vid-oai', 'base-url': 'https://video-gw.example/v1' },
                    ],
                },
            },
            textgenerationwebui_settings: {
                server_urls: {
                    llamacpp: 'http://llamacpp.internal:8080',
                },
            },
        }), 'utf8');
        const sm = new SecretManager(directories);
        sm.writeSecret(SECRET_KEYS.OPENAI, 'sk-oai-official', { label: 'OAI Official', activate: true });
        const oaiBound = sm.writeSecret(SECRET_KEYS.OPENAI, 'sk-oai-bound', { label: 'OAI Bound', activate: false });
        const oaiResponsesBound = sm.writeSecret(SECRET_KEYS.OPENAI_RESPONSES, 'sk-oai-responses-bound', { label: 'OAI Responses Bound', activate: false });
        sm.writeSecret(SECRET_KEYS.MAKERSUITE, 'sk-google-official', { label: 'Google Official', activate: true });
        sm.writeSecret(SECRET_KEYS.ZAI, 'sk-zai-official', { label: 'ZAI Official', activate: true });
        sm.writeSecret(SECRET_KEYS.LLAMACPP, 'sk-llamacpp-active', { label: 'LlamaCpp Key', activate: true });
        secretIds = {
            oaiBound: typeof oaiBound === 'string' ? oaiBound : oaiBound.id,
            oaiResponsesBound: typeof oaiResponsesBound === 'string' ? oaiResponsesBound : oaiResponsesBound.id,
        };
    });

    const prevEnvOverrides = process.env.LUKER_REQUEST_OVERRIDES;

    afterAll(() => {
        if (prevEnvOverrides === undefined) {
            delete process.env.LUKER_REQUEST_OVERRIDES;
        } else {
            process.env.LUKER_REQUEST_OVERRIDES = prevEnvOverrides;
        }
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    beforeEach(() => {
        fetchMock.mockReset();
        delete process.env.LUKER_REQUEST_OVERRIDES;
    });

    test('POST /generate-video on openai and google preserves existing socket close listeners and supports base_url / reverse_proxy', async () => {
        // 1. OpenAI /generate-video with base_url + bound secret_id
        const oaiSocket = new EventEmitter();
        const keepAliveCloseHandler = () => {};
        oaiSocket.on('close', keepAliveCloseHandler);

        fetchMock
            .mockResolvedValueOnce(jsonRes({ id: 'vid_1' }))
            .mockResolvedValueOnce(jsonRes({ status: 'completed', progress: 100 }))
            .mockResolvedValueOnce(bytesRes(Buffer.from('mp4-bytes')));

        const oaiRes = await invokeExpressRouter(openaiRouter, 'POST', '/generate-video', {
            prompt: 'A flying whale',
            model: 'sora-2',
            base_url: 'https://video-gw.example/v1',
            secret_id: secretIds.oaiBound,
        }, { directories, socket: oaiSocket });

        expect(oaiRes.status).toBe(200);
        expect(oaiRes.json).toEqual({ format: 'mp4', data: Buffer.from('mp4-bytes').toString('base64') });
        expect(oaiSocket.listeners('close')).toEqual([keepAliveCloseHandler]);
        expect(fetchMock.mock.calls.map(c => String(c[0]))).toEqual([
            'https://video-gw.example/v1/videos',
            'https://video-gw.example/v1/videos/vid_1',
            'https://video-gw.example/v1/videos/vid_1/content',
        ]);
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-oai-bound');

        // 2. OpenAI /generate-video with keyless reverse_proxy isolates official secret
        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(jsonRes({ id: 'vid_2' }))
            .mockResolvedValueOnce(jsonRes({ status: 'completed' }))
            .mockResolvedValueOnce(bytesRes(Buffer.from('proxy-mp4')));

        const oaiProxyRes = await invokeExpressRouter(openaiRouter, 'POST', '/generate-video', {
            prompt: 'Sunset',
            reverse_proxy: 'https://sora-proxy.example/custom/v1',
            proxy_password: '',
        }, { directories, socket: oaiSocket });

        expect(oaiProxyRes.status).toBe(200);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://sora-proxy.example/custom/v1/videos');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();

        // 2b. OpenAI /generate-video maps api_url to base_url even when base_url / reverse_proxy are whitespace-only
        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(jsonRes({ id: 'vid_ws' }))
            .mockResolvedValueOnce(jsonRes({ status: 'completed' }))
            .mockResolvedValueOnce(bytesRes(Buffer.from('ws-mp4')));

        const oaiWhitespaceRes = await invokeExpressRouter(openaiRouter, 'POST', '/generate-video', {
            prompt: 'Ocean waves',
            reverse_proxy: '   ',
            base_url: '   ',
            api_url: '  https://video-gw.example/v1  ',
            secret_id: secretIds.oaiBound,
        }, { directories, socket: oaiSocket });

        expect(oaiWhitespaceRes.status).toBe(200);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://video-gw.example/v1/videos');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-oai-bound');

        // 2c. OpenAI /generate-video resolves explicit secret_id stored in SECRET_KEYS.OPENAI_RESPONSES
        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(jsonRes({ id: 'vid_resp' }))
            .mockResolvedValueOnce(jsonRes({ status: 'completed' }))
            .mockResolvedValueOnce(bytesRes(Buffer.from('resp-mp4')));

        const oaiResponsesProfileRes = await invokeExpressRouter(openaiRouter, 'POST', '/generate-video', {
            prompt: 'Aurora borealis',
            base_url: 'https://video-gw.example/v1',
            secret_id: secretIds.oaiResponsesBound,
        }, { directories, socket: oaiSocket });

        expect(oaiResponsesProfileRes.status).toBe(200);
        expect(String(fetchMock.mock.calls[0][0])).toBe('https://video-gw.example/v1/videos');
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-oai-responses-bound');

        // 3. Google /generate-video preserves existing socket close listeners, strips auth headers on cross-host videoUri, and enforces getUntrustedRequestAgent()
        fetchMock.mockReset();
        const googleSocket = new EventEmitter();
        googleSocket.on('close', keepAliveCloseHandler);

        fetchMock
            .mockResolvedValueOnce(jsonRes({ name: 'operations/veo-1' }))
            .mockResolvedValueOnce(jsonRes({
                done: true,
                response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://video-dl.example/out.mp4' } }] } },
            }))
            .mockResolvedValueOnce(bytesRes(Buffer.from('veo-bytes')));

        const googleRes = await invokeExpressRouter(googleRouter, 'POST', '/generate-video', {
            prompt: 'Ocean waves',
            model: 'veo-3.1-generate-preview',
            api: 'makersuite',
        }, { directories, socket: googleSocket });

        expect(googleRes.status).toBe(200);
        expect(googleRes.json).toEqual({ video: Buffer.from('veo-bytes').toString('base64') });
        expect(googleSocket.listeners('close')).toEqual([keepAliveCloseHandler]);
        expect(fetchMock.mock.calls[2][0]).toBe('https://video-dl.example/out.mp4');
        expect(fetchMock.mock.calls[2][1].headers).toBeUndefined();
        const passedUntrustedAgent = fetchMock.mock.calls[2][1].agent;
        expect(passedUntrustedAgent).toBe(getUntrustedRequestAgent());

        // Verify the exact untrusted agent wired by /generate-video blocks loopback SSRF at socket connect time
        let privateVideoHits = 0;
        const privateVideoServer = http.createServer((_req, res) => {
            privateVideoHits += 1;
            res.writeHead(200, { 'Content-Type': 'video/mp4' });
            res.end(Buffer.from('secret-mp4'));
        });
        await new Promise(resolve => privateVideoServer.listen(0, '127.0.0.1', resolve));
        const privateVideoPort = privateVideoServer.address().port;
        try {
            await expect(new Promise((resolve, reject) => {
                const probeReq = http.get(`http://127.0.0.1:${privateVideoPort}/secret.mp4`, { agent: passedUntrustedAgent }, resolve);
                probeReq.on('error', reject);
            })).rejects.toThrow(/private|forbidden|blocked|not allowed|address/i);
            expect(privateVideoHits).toBe(0);
        } finally {
            privateVideoServer.closeAllConnections?.();
            await new Promise(resolve => privateVideoServer.close(resolve));
        }

        // Same-host official Google videoUri retains x-goog-api-key header
        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(jsonRes({ name: 'operations/veo-same' }))
            .mockResolvedValueOnce(jsonRes({
                done: true,
                response: {
                    generateVideoResponse: {
                        generatedSamples: [{ video: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/veo-same:download?alt=media' } }],
                    },
                },
            }))
            .mockResolvedValueOnce(bytesRes(Buffer.from('veo-same-bytes')));

        const googleSameHostRes = await invokeExpressRouter(googleRouter, 'POST', '/generate-video', {
            prompt: 'Calm lake',
            model: 'veo-3.1-generate-preview',
            api: 'makersuite',
        }, { directories, socket: googleSocket });
        expect(googleSameHostRes.status).toBe(200);
        expect(fetchMock.mock.calls[2][1].headers['x-goog-api-key']).toBe('sk-google-official');

        // 4. Z.AI /generate-video preserves existing socket close listeners and polls beyond 30 attempts without fixed cap
        fetchMock.mockReset();
        const zaiSocket = new EventEmitter();
        zaiSocket.on('close', keepAliveCloseHandler);
        fetchMock.mockResolvedValueOnce(jsonRes({ id: 'zai-vid-1' }));
        for (let i = 0; i < 32; i++) {
            fetchMock.mockResolvedValueOnce(jsonRes({ task_status: 'PROCESSING' }));
        }
        fetchMock.mockResolvedValueOnce(jsonRes({
            task_status: 'SUCCESS',
            video_result: [{ url: 'https://cdn.z.ai/video.mp4' }],
        }));
        fetchMock.mockResolvedValueOnce(bytesRes(Buffer.from('zai-mp4-bytes')));

        const zaiRes = await invokeExpressRouter(sdRouter, 'POST', '/zai/generate-video', {
            prompt: 'ocean waves',
            model: 'cogvideox-3',
        }, { directories, socket: zaiSocket });

        expect(zaiRes.status).toBe(200);
        expect(zaiRes.json).toEqual({ format: 'mp4', video: Buffer.from('zai-mp4-bytes').toString('base64') });
        expect(zaiSocket.listeners('close')).toEqual([keepAliveCloseHandler]);
        expect(fetchMock).toHaveBeenCalledTimes(35);
    });

    test('text-completions /ollama/download, /ollama/caption-image, /llamacpp/props, and /llamacpp/slots inject setAdditionalHeaders', async () => {
        process.env.LUKER_REQUEST_OVERRIDES = JSON.stringify([
            { hosts: ['ollama.internal:11434'], headers: { 'X-Ollama-Proxy-Auth': 'ollama-token' } },
            { hosts: ['llamacpp.internal:8080'], headers: { 'X-Llama-Custom': 'llama-custom' } },
        ]);

        // 1. /ollama/download
        fetchMock.mockResolvedValueOnce(jsonRes({ status: 'success' }));
        const dlRes = await invokeExpressRouter(textCompletionsRouter, 'POST', '/ollama/download', {
            name: 'llama3:latest',
            api_server: 'http://ollama.internal:11434',
        }, { directories });
        expect(dlRes.status).toBe(200);
        expect(fetchMock.mock.calls[0][1].headers['X-Ollama-Proxy-Auth']).toBe('ollama-token');

        // 2. /ollama/caption-image
        fetchMock.mockResolvedValueOnce(jsonRes({ response: 'A cute cat' }));
        const capRes = await invokeExpressRouter(textCompletionsRouter, 'POST', '/ollama/caption-image', {
            server_url: 'http://ollama.internal:11434/v1',
            model: 'llava',
            prompt: 'Describe',
            image: 'AAAA',
        }, { directories });
        expect(capRes.status).toBe(200);
        expect(capRes.json).toEqual({ caption: 'A cute cat' });
        expect(fetchMock.mock.calls[1][1].headers['X-Ollama-Proxy-Auth']).toBe('ollama-token');

        // 3. /llamacpp/props (injects both LLAMACPP secret Bearer token and requestOverrides header)
        fetchMock.mockResolvedValueOnce(jsonRes({ default_generation_settings: {} }));
        const propsRes = await invokeExpressRouter(textCompletionsRouter, 'POST', '/llamacpp/props', {
            server_url: 'http://llamacpp.internal:8080/v1',
        }, { directories });
        expect(propsRes.status).toBe(200);
        expect(fetchMock.mock.calls[2][1].headers.Authorization).toBe('Bearer sk-llamacpp-active');
        expect(fetchMock.mock.calls[2][1].headers['X-Llama-Custom']).toBe('llama-custom');

        // 4. /llamacpp/slots (both GET info and POST save)
        fetchMock.mockResolvedValueOnce(jsonRes([{ id: 0 }]));
        const slotsInfoRes = await invokeExpressRouter(textCompletionsRouter, 'POST', '/llamacpp/slots', {
            server_url: 'http://llamacpp.internal:8080',
            action: 'info',
        }, { directories });
        expect(slotsInfoRes.status).toBe(200);
        expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer sk-llamacpp-active');
        expect(fetchMock.mock.calls[3][1].headers['X-Llama-Custom']).toBe('llama-custom');

        fetchMock.mockResolvedValueOnce(jsonRes({ filename: 'slot0.bin' }));
        const slotsSaveRes = await invokeExpressRouter(textCompletionsRouter, 'POST', '/llamacpp/slots', {
            server_url: 'http://llamacpp.internal:8080',
            action: 'save',
            id_slot: '0',
            filename: 'slot0.bin',
        }, { directories });
        expect(slotsSaveRes.status).toBe(200);
        expect(fetchMock.mock.calls[4][1].headers.Authorization).toBe('Bearer sk-llamacpp-active');
        expect(fetchMock.mock.calls[4][1].headers['X-Llama-Custom']).toBe('llama-custom');

        // Nonexistent explicit secret_id returns 400
        const badSecretRes = await invokeExpressRouter(textCompletionsRouter, 'POST', '/llamacpp/props', {
            server_url: 'http://llamacpp.internal:8080',
            secret_id: 'sec-does-not-exist',
        }, { directories });
        expect(badSecretRes.status).toBe(400);
    });

    test('text-completions /props omits chat_template_hash instead of throwing 500 when chat_template is missing', async () => {
        fetchMock.mockResolvedValueOnce(jsonRes({ default_generation_settings: { n_ctx: 4096 } }));

        const res = await invokeExpressRouter(textCompletionsRouter, 'POST', '/props', {
            api_server: 'http://llamacpp.internal:8080',
            api_type: 'llamacpp',
        }, { directories });

        expect(res.status).toBe(200);
        expect(res.json.default_generation_settings).toEqual({ n_ctx: 4096 });
        expect(res.json.chat_template_hash).toBeUndefined();
    });
});
