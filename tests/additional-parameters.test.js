import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(new URL('../default/config.yaml', import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1'));
const upstream = jest.fn();
jest.unstable_mockModule('../src/net/fetch.js', () => ({ default: upstream }));
jest.unstable_mockModule('../src/users.js', () => ({ getCookieSecret: () => 'synthetic-cookie' }));
const { SecretManager, SECRET_KEYS } = await import('../src/endpoints/secrets.js');
const { applyAdditionalBodyParameters, getAdditionalHeaders, getAdditionalParameters } = await import('../src/additional-parameters.js');

describe('applyAdditionalBodyParameters', () => {
    test('merges objects deeply and replaces everything else', () => {
        const body = { model: 'm', temperature: 1, generationConfig: { temperature: 0.7, thinkingConfig: { thinkingLevel: 'low' } }, stop: ['a'] };
        applyAdditionalBodyParameters(body, { include_body: 'generationConfig:\n  thinkingConfig:\n    thinkingLevel: high\nstop:\n  - b\ntop_k: 20' });
        expect(body).toEqual({ model: 'm', temperature: 1, generationConfig: { temperature: 0.7, thinkingConfig: { thinkingLevel: 'high' } }, stop: ['b'], top_k: 20 });
    });

    test('the user value wins over what was built, whatever its type', () => {
        const body = { reasoning_effort: 'high', thinking: { type: 'adaptive' } };
        applyAdditionalBodyParameters(body, { include_body: 'reasoning_effort: xhigh\nthinking: null' });
        expect(body).toEqual({ reasoning_effort: 'xhigh', thinking: null });
    });

    test('removes fields by name and by dotted path, after the additions', () => {
        const body = { temperature: 1, top_p: 1, generationConfig: { thinkingConfig: { a: 1 }, topK: 5 }, 'dotted.key': 1 };
        applyAdditionalBodyParameters(body, { include_body: 'presence_penalty: 0', exclude_body: '- temperature\n- generationConfig.thinkingConfig\n- dotted.key\n- presence_penalty\n- missing.path.here' });
        expect(body).toEqual({ top_p: 1, generationConfig: { topK: 5 } });
    });

    test('accepts a list of mappings and the mapping form of the removal list', () => {
        const body = { a: 1, b: 2 };
        applyAdditionalBodyParameters(body, { include_body: '- c: 3\n- d: 4', exclude_body: 'a:\nb:' });
        expect(body).toEqual({ c: 3, d: 4 });
    });

    test('invalid YAML and empty input leave the body alone', () => {
        const body = { a: 1 };
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            applyAdditionalBodyParameters(body, { include_body: 'a: [1, 2', exclude_body: '   ' });
            applyAdditionalBodyParameters(body, {});
            applyAdditionalBodyParameters(body, undefined);
        } finally {
            warn.mockRestore();
        }
        expect(body).toEqual({ a: 1 });
    });

    test('cannot reach the prototype', () => {
        const body = { a: { b: 1 } };
        applyAdditionalBodyParameters(body, { include_body: '__proto__:\n  polluted: true\na:\n  constructor: 1', exclude_body: '- __proto__.toString\n- a.__proto__' });
        expect({}.polluted).toBeUndefined();
        expect(Object.hasOwn(body.a, 'constructor')).toBe(false);
        expect(typeof {}.toString).toBe('function');
    });
});

describe('getAdditionalHeaders', () => {
    test('passes ordinary headers and drops the ones a source sets itself', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            expect(getAdditionalHeaders({ include_headers: 'anthropic-beta: feature-2026\nAuthorization: Bearer nope\nX-API-Key: nope\nx-goog-api-key: nope\nCookie: a=b\nX-Count: 3\nX-Object:\n  a: 1' }))
                .toEqual({ 'anthropic-beta': 'feature-2026', 'X-Count': '3' });
        } finally {
            warn.mockRestore();
        }
        expect(getAdditionalHeaders({})).toEqual({});
        expect(getAdditionalHeaders(undefined)).toEqual({});
    });
});

describe('getAdditionalParameters', () => {
    test('Custom reads its own three settings, every other source reads additional_parameters', () => {
        expect(getAdditionalParameters({ chat_completion_source: 'custom', custom_include_body: 'a: 1', custom_exclude_body: '- b', custom_include_headers: 'X: y', additional_parameters: { include_body: 'ignored: 1' } }))
            .toEqual({ include_body: 'a: 1', exclude_body: '- b', include_headers: 'X: y' });
        expect(getAdditionalParameters({ chat_completion_source: 'claude', additional_parameters: { include_body: 'a: 1' }, custom_include_body: 'ignored: 1' })).toEqual({ include_body: 'a: 1' });
        expect(getAdditionalParameters({ chat_completion_source: 'claude' })).toEqual({});
    });
});

describe('through the generate endpoint', () => {
    let directory;
    let server;
    let base;
    let getTaskByRequestId;
    let jobSeq = 0;

    const post = async body => {
        const jobId = `add-params-${++jobSeq}`;
        const response = await fetch(`${base}/chat/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, luker_generation: { job_id: jobId } }),
        });
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
            const job = getTaskByRequestId(jobId, 'synthetic');
            if (job && job.status !== 'running') break;
            await new Promise(r => setTimeout(r, 10));
        }
        return response;
    };

    beforeAll(async () => {
        const { initStorage } = await import('../src/storage/index.js');
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'st-additional-parameters-'));
        fs.writeFileSync(path.join(directory, 'settings.json'), JSON.stringify({
            oai_settings: {
                custom_url: 'https://provider.test/v1',
            },
        }));
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: directory }),
        });
        const manager = new SecretManager({ root: directory });
        manager.writeSecret(SECRET_KEYS.OPENAI, 'synthetic-openai', 'OpenAI');
        manager.writeSecret(SECRET_KEYS.CLAUDE, 'synthetic-claude', 'Claude');
        manager.writeSecret(SECRET_KEYS.CUSTOM, 'synthetic-custom', 'Custom');
        const { default: express } = await import('express');
        const { router: chat } = await import('../src/endpoints/backends/chat-completions.js');
        ({ getTaskByRequestId } = await import('../src/ws-delivery/task-store.js'));
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = { directories: { root: directory }, profile: { handle: 'synthetic', name: 'Synthetic' } }; next(); });
        app.use('/chat', chat);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        const { getStorageEngine } = await import('../src/storage/index.js');
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        if (directory) fs.rmSync(directory, { recursive: true });
    });
    beforeEach(() => {
        upstream.mockReset();
        upstream.mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], content: [{ type: 'text', text: 'ok' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        }));
    });

    const sent = () => ({ body: JSON.parse(upstream.mock.calls[0][1].body), headers: upstream.mock.calls[0][1].headers });
    const messages = [{ role: 'user', content: 'Hi' }];

    test('a source on the shared path gets its additional parameters and headers', async () => {
        const response = await post({ chat_completion_source: 'openai', model: 'gpt-4o', messages, temperature: 0.5, max_tokens: 10,
            additional_parameters: { include_body: 'reasoning_effort: xhigh\nservice_tier: flex', exclude_body: '- temperature', include_headers: 'X-Test: yes\nAuthorization: Bearer hijack' } });
        expect(response.status).toBe(200);
        const { body, headers } = sent();
        expect(body.reasoning_effort).toBe('xhigh');
        expect(body.service_tier).toBe('flex');
        expect(body).not.toHaveProperty('temperature');
        expect(headers['X-Test']).toBe('yes');
        expect(headers.Authorization).toBe('Bearer synthetic-openai');
    });

    test('a source with its own request builder gets them too', async () => {
        const response = await post({ chat_completion_source: 'claude', model: 'claude-sonnet-5-5', messages, max_tokens: 10,
            additional_parameters: { include_body: 'output_config:\n  effort: xhigh', exclude_body: '- stop_sequences', include_headers: 'anthropic-beta: synthetic-beta\nx-api-key: hijack' } });
        expect(response.status).toBe(200);
        const { body, headers } = sent();
        expect(body.output_config.effort).toBe('xhigh');
        expect(body).not.toHaveProperty('stop_sequences');
        expect(headers['anthropic-beta']).toBe('synthetic-beta');
        expect(headers['x-api-key']).toBe('synthetic-claude');
    });

    test('Custom merges deeply and keeps its own header handling', async () => {
        const response = await post({ chat_completion_source: 'custom', custom_url: 'https://provider.test/v1', model: 'm', messages, max_tokens: 10,
            custom_include_body: 'extra:\n  nested: 1\nmax_completion_tokens: 10', custom_exclude_body: '- max_tokens', custom_include_headers: 'X-Custom: yes',
            additional_parameters: { include_body: 'ignored: true' } });
        expect(response.status).toBe(200);
        const { body, headers } = sent();
        expect(body.extra).toEqual({ nested: 1 });
        expect(body.max_completion_tokens).toBe(10);
        expect(body).not.toHaveProperty('max_tokens');
        expect(body).not.toHaveProperty('ignored');
        expect(headers['X-Custom']).toBe('yes');
    });

    test('nothing changes without additional parameters', async () => {
        await post({ chat_completion_source: 'openai', model: 'gpt-4o', messages, temperature: 0.5, max_tokens: 10 });
        expect(sent().body.temperature).toBe(0.5);
    });

    test('empty additional_parameters object does not swallow legacy custom_include_* or bypass self-supplied auth header isolation', async () => {
        const res1 = await post({
            chat_completion_source: 'openai',
            model: 'gpt-4o',
            messages,
            temperature: 0.5,
            max_tokens: 10,
            additional_parameters: {},
            custom_include_body: 'service_tier: flex',
            custom_exclude_body: '- temperature',
            custom_include_headers: 'X-Legacy: applied',
        });
        expect(res1.status).toBe(200);
        const sent1 = sent();
        expect(sent1.body.service_tier).toBe('flex');
        expect(sent1.body).not.toHaveProperty('temperature');
        expect(sent1.headers['X-Legacy']).toBe('applied');
        expect(sent1.headers.Authorization).toBe('Bearer synthetic-openai');

        upstream.mockClear();
        const res2 = await post({
            chat_completion_source: 'claude',
            base_url: 'https://claude-relay.test/v1',
            model: 'claude-sonnet-4-5',
            messages,
            max_tokens: 10,
            additional_parameters: { include_body: '', exclude_body: '', include_headers: '' },
            custom_include_body: 'output_config:\n  effort: high',
            custom_include_headers: 'Authorization: Bearer sk-self-supplied',
        });
        expect(res2.status).toBe(200);
        const sent2 = sent();
        expect(sent2.body.output_config).toEqual({ effort: 'high' });
        expect(sent2.headers.Authorization).toBe('Bearer sk-self-supplied');
        expect(sent2.headers['x-api-key']).toBeUndefined();
    });
});

describe('through the status endpoint', () => {
    let directory;
    let server;
    let base;

    const postStatus = body => fetch(`${base}/chat/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });

    const clearSecrets = () => {
        const fp = path.join(directory, 'secrets.json');
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
    };

    const mockUpstreamOk = () => {
        upstream.mockImplementation(async (url) => {
            const urlStr = String(url);
            if (urlStr.includes('/v1beta/models')) {
                return new Response(JSON.stringify({
                    models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (urlStr.includes('/publishers/google/models')) {
                return new Response(JSON.stringify({
                    publisherModels: [{ name: 'publishers/google/models/gemini-2.5-pro' }],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (urlStr.includes('api.fireworks.ai')) {
                return new Response(JSON.stringify({
                    models: [{ name: 'accounts/fireworks/models/test', displayName: 'Test', contextLength: 8192 }],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (urlStr.includes('/ai/models/search')) {
                return new Response(JSON.stringify({
                    result: [{ name: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            if (urlStr.includes('/openai/deployments/')) {
                return new Response(JSON.stringify({ model: 'gpt-4o-azure' }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ data: [{ id: 'model-1' }] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            });
        });
    };

    beforeAll(async () => {
        const { initStorage } = await import('../src/storage/index.js');
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'st-additional-status-'));
        fs.writeFileSync(path.join(directory, 'settings.json'), JSON.stringify({}));
        await initStorage({
            mode: 'fs',
            directoriesByHandle: () => ({ root: directory }),
        });
        const { default: express } = await import('express');
        const { router: chat } = await import('../src/endpoints/backends/chat-completions.js');
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = { directories: { root: directory }, profile: { handle: 'synthetic', name: 'Synthetic' } }; next(); });
        app.use('/chat', chat);
        server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        const { getStorageEngine } = await import('../src/storage/index.js');
        const engine = getStorageEngine();
        if (engine && typeof engine.close === 'function') {
            await engine.close();
        }
        if (directory) fs.rmSync(directory, { recursive: true, force: true });
    });

    beforeEach(() => {
        clearSecrets();
        upstream.mockReset();
        mockUpstreamOk();
    });

    test.each([
        { source: 'openai', secretKey: SECRET_KEYS.OPENAI, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'mistralai', secretKey: SECRET_KEYS.MISTRALAI, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'xai', secretKey: SECRET_KEYS.XAI, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'moonshot', secretKey: SECRET_KEYS.MOONSHOT, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'openrouter', secretKey: SECRET_KEYS.OPENROUTER, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'deepseek', secretKey: SECRET_KEYS.DEEPSEEK, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'openai_responses', secretKey: SECRET_KEYS.OPENAI_RESPONSES, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'siliconflow', secretKey: SECRET_KEYS.SILICONFLOW, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'claude', secretKey: SECRET_KEYS.CLAUDE, expectedAuthHeader: ['x-api-key', 'synthetic-key'] },
        { source: 'fireworks', secretKey: SECRET_KEYS.FIREWORKS, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'workers_ai', secretKey: SECRET_KEYS.WORKERS_AI, extraBody: { workers_ai_account_id: 'acct-1' }, expectedAuthHeader: ['Authorization', 'Bearer synthetic-key'] },
        { source: 'azure_openai', secretKey: SECRET_KEYS.AZURE_OPENAI, extraBody: { azure_base_url: 'https://azure.test', azure_deployment_name: 'dep-1', azure_api_version: '2024-02-01' }, expectedAuthHeader: ['api-key', 'synthetic-key'] },
    ])('/status merges non-reserved additional_parameters.include_headers and drops reserved credential overrides for $source', async ({ source, secretKey, extraBody = {}, expectedAuthHeader }) => {
        const manager = new SecretManager({ root: directory });
        manager.writeSecret(secretKey, 'synthetic-key', source);

        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const res = await postStatus({
                chat_completion_source: source,
                ...extraBody,
                additional_parameters: {
                    include_headers: 'X-Probe-Tag: allowed\nAuthorization: Bearer hijack\nx-api-key: hijack\nx-goog-api-key: hijack\napi-key: hijack',
                },
            });
            expect(res.status).toBe(200);
            expect(upstream).toHaveBeenCalled();

            const [, options] = upstream.mock.calls[0];
            const [headerName, headerValue] = expectedAuthHeader;
            expect(options.headers['X-Probe-Tag']).toBe('allowed');
            expect(options.headers[headerName]).toBe(headerValue);
        } finally {
            warn.mockRestore();
        }
    });

    test('/status merges non-reserved additional_parameters.include_headers and preserves query key auth for makersuite', async () => {
        const manager = new SecretManager({ root: directory });
        manager.writeSecret(SECRET_KEYS.MAKERSUITE, 'synthetic-key', 'makersuite');

        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const res = await postStatus({
                chat_completion_source: 'makersuite',
                additional_parameters: {
                    include_headers: 'X-Probe-Tag: allowed\nAuthorization: Bearer hijack\nx-api-key: hijack\nx-goog-api-key: hijack\napi-key: hijack',
                },
            });
            expect(res.status).toBe(200);
            expect(upstream).toHaveBeenCalled();

            const [url, options] = upstream.mock.calls[0];
            expect(String(url)).toContain('key=synthetic-key');
            expect(options.headers['X-Probe-Tag']).toBe('allowed');
            expect(options.headers['x-goog-api-key']).toBeUndefined();
            expect(options.headers.Authorization).toBeUndefined();
        } finally {
            warn.mockRestore();
        }
    });

    test.each([
        { source: 'openai', extraBody: {} },
        { source: 'makersuite', extraBody: {} },
        { source: 'mistralai', extraBody: {} },
        { source: 'xai', extraBody: {} },
        { source: 'moonshot', extraBody: {} },
        { source: 'claude', extraBody: {} },
        { source: 'workers_ai', extraBody: { workers_ai_account_id: 'acct-1' } },
        { source: 'azure_openai', extraBody: { azure_base_url: 'https://azure.test', azure_deployment_name: 'dep-1', azure_api_version: '2024-02-01' } },
    ])('/status rejects missing key with 400 when only additional_parameters.include_headers carries reserved auth for $source', async ({ source, extraBody }) => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const res = await postStatus({
                chat_completion_source: source,
                ...extraBody,
                additional_parameters: {
                    include_headers: 'Authorization: Bearer disallowed\nx-api-key: disallowed\nx-goog-api-key: disallowed\napi-key: disallowed',
                },
            });
            expect(res.status).toBe(400);
            expect(upstream).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    test.each([
        { source: 'openai', authHeader: ['Authorization', 'Bearer self-oai'], extraBody: {} },
        { source: 'makersuite', authHeader: ['x-goog-api-key', 'AIzaSelfMs'], extraBody: {}, expectNoKeyParam: true },
        { source: 'mistralai', authHeader: ['Authorization', 'Bearer self-mistral'], extraBody: {} },
        { source: 'xai', authHeader: ['Authorization', 'Bearer self-xai'], extraBody: {} },
        { source: 'moonshot', authHeader: ['Authorization', 'Bearer self-moonshot'], extraBody: {} },
        { source: 'claude', authHeader: ['x-api-key', 'sk-self-claude'], extraBody: {} },
        { source: 'fireworks', authHeader: ['Authorization', 'Bearer self-fw'], extraBody: { draft_probe: true } },
        { source: 'workers_ai', authHeader: ['Authorization', 'Bearer self-cf'], extraBody: { workers_ai_account_id: 'acct-1' } },
        { source: 'vertexai', authHeader: ['Authorization', 'Bearer self-vx'], extraBody: { vertexai_region: 'us-central1' } },
        { source: 'azure_openai', authHeader: ['api-key', 'self-azure-key'], extraBody: { azure_base_url: 'https://azure.test', azure_deployment_name: 'dep-1', azure_api_version: '2024-02-01' } },
    ])('/status accepts legacy custom_include_headers self-supplied auth with zero saved secrets for $source', async ({ source, authHeader, extraBody, expectNoKeyParam = false }) => {
        const [headerName, headerValue] = authHeader;
        const res = await postStatus({
            chat_completion_source: source,
            ...extraBody,
            custom_include_headers: `${headerName}: ${headerValue}\nX-Custom-Tag: ok`,
        });
        expect(res.status).toBe(200);
        expect(upstream).toHaveBeenCalled();

        const [url, options] = upstream.mock.calls[0];
        expect(options.headers[headerName]).toBe(headerValue);
        expect(options.headers['X-Custom-Tag']).toBe('ok');
        expect(expectNoKeyParam && String(url).includes('key=')).toBe(false);
    });
});
