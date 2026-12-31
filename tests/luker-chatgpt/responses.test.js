// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from 'node:events';
import { Readable } from 'node:stream';

import { describe, expect, test } from '@jest/globals';
import express from 'express';
import fetch, { Response } from '../../src/net/fetch.js';

import { createProtocolStreamParser } from '../../public/scripts/lib/protocol-parser/index.js';
import { createChatGPTRoutes, isAuthorizedPlanRequest } from '../../src/luker-chatgpt/routes.js';
import {
    CHATGPT_RESPONSES_URL,
    collectPlanResponse,
    normalizePlanResponse,
    requestPlanResponse,
    toPlanRequest,
} from '../../src/luker-chatgpt/responses.js';
import { ChatGPTAuthError } from '../../src/luker-chatgpt/runtime.js';

describe('ChatGPT plan Responses adapter and local routes', () => {
    const sampleResult = {
        object: 'response',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'LUKER_OK' }] }],
    };

    const sampleEvents = [
        { type: 'response.created', response: { status: 'in_progress', output: [] } },
        { type: 'response.output_text.delta', delta: 'LUKER_OK' },
        { type: 'response.completed', response: sampleResult },
    ];

    test('toPlanRequest whitelists supported fields, omits preview-unsupported params, converts system items, and injects additional_tools', () => {
        const planBody = toPlanRequest({
            model: 'gpt-6.2-sol',
            instructions: 'Be concise.',
            input: [
                { role: 'system', content: 'Mid-conversation rule' },
                { role: 'user', content: 'Hello' },
            ],
            temperature: 0.8,
            top_p: 0.5,
            max_output_tokens: 512,
            previous_response_id: 'resp_old',
            user: 'alice',
            reasoning: { effort: 'medium', summary: 'auto' },
            include: ['reasoning.encrypted_content', 'other.field'],
            text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } }, verbosity: 'low' },
            tools: [
                { type: 'function', name: 'lookup', parameters: { type: 'object' } },
                { type: 'web_search' },
                { type: 'image_generation' },
            ],
            tool_choice: 'auto',
            parallel_tool_calls: true,
        });

        expect(planBody.store).toBe(false);
        expect(planBody.stream).toBe(true);
        expect(planBody.instructions).toBe('Be concise.');
        expect(planBody.include).toEqual(['reasoning.encrypted_content']);
        expect(planBody.text).toEqual({
            format: { type: 'json_schema', name: 'out', schema: { type: 'object' } },
            verbosity: 'low',
        });
        expect(planBody.tools).toEqual([{ type: 'web_search' }]);
        expect(planBody.tool_choice).toBe('auto');
        expect(planBody.parallel_tool_calls).toBe(true);
        expect(planBody.input[0]).toEqual({
            type: 'additional_tools',
            role: 'developer',
            tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
        });
        expect(planBody.input[1]).toEqual({ role: 'developer', content: 'Mid-conversation rule' });
        for (const forbidden of ['temperature', 'top_p', 'max_output_tokens', 'previous_response_id', 'user']) {
            expect(planBody).not.toHaveProperty(forbidden);
        }
    });

    test('requestPlanResponse retries once on 401, blocks cross-account retry, preserves headers/error codes, and guards pre-aborted signals', async () => {
        const sent = [];
        const fetchImpl = async (url, opts) => {
            sent.push({ url, opts });
            if (sent.length === 1) {
                return new Response('unauthorized', { status: 401 });
            }
            return new Response(
                sampleEvents.map(e => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''),
                { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_ok_1' } },
            );
        };
        const getAccessToken = async (_user, rejected) => ({
            accountId: 'acct-a',
            access: rejected?.access === 'tok-1' ? 'tok-2' : 'tok-1',
        });

        // Streaming pass with 401 refresh retry.
        const streamResp = await requestPlanResponse(
            { user: {}, body: { stream: true }, signal: new AbortController().signal },
            { model: 'gpt-demo', input: [], store: false, stream: true },
            { fetchImpl, getAccessToken },
        );
        expect(sent).toHaveLength(2);
        expect(sent[0].url).toBe(CHATGPT_RESPONSES_URL);
        expect(sent[0].opts.redirect).toBe('error');
        expect(sent[0].opts.headers.Authorization).toBe('Bearer tok-1');
        expect(sent[1].opts.headers.Authorization).toBe('Bearer tok-2');
        expect(streamResp.status).toBe(200);
        expect(streamResp.headers.get('x-request-id')).toBe('req_ok_1');
        const parser = createProtocolStreamParser('openai_responses');
        const rawStream = await streamResp.text();
        for (const frame of rawStream.trim().split('\r\n\r\n')) {
            parser.feedFrame(frame.slice(6));
        }
        expect(parser.finish().text).toBe('LUKER_OK');

        // Non-streaming pass collects terminal response.completed JSON.
        const quietResp = await requestPlanResponse(
            { user: {}, body: { stream: false }, signal: new AbortController().signal },
            { model: 'gpt-demo', input: [], store: false, stream: true },
            { fetchImpl, getAccessToken },
        );
        expect(quietResp.status).toBe(200);
        expect(await quietResp.json()).toEqual(sampleResult);

        // Structured upstream error preserves status, code, param, and rate-limit/request-id headers.
        const structuredResp = await requestPlanResponse(
            { user: {}, body: { stream: true }, signal: new AbortController().signal },
            { model: 'gpt-demo', input: [], store: false, stream: true },
            {
                fetchImpl: async () => new Response(JSON.stringify({
                    error: {
                        code: 'subscription_sharing_usage_limit_exceeded',
                        type: 'rate_limit_error',
                        message: 'limit reached',
                    },
                }), {
                    status: 429,
                    headers: {
                        'content-type': 'application/json',
                        'retry-after': '120',
                        'x-request-id': 'req_429',
                    },
                }),
                getAccessToken: async () => ({ accountId: 'acct-a', access: 'tok-ok' }),
            },
        );
        expect(structuredResp.status).toBe(429);
        expect(structuredResp.headers.get('retry-after')).toBe('120');
        expect(structuredResp.headers.get('x-request-id')).toBe('req_429');
        expect(await structuredResp.json()).toMatchObject({
            error: { code: 'subscription_sharing_usage_limit_exceeded' },
        });

        // Direct-route admission `{ detail }` body is preserved safely.
        const detailResp = await requestPlanResponse(
            { user: {}, body: { stream: true }, signal: new AbortController().signal },
            { model: 'gpt-demo', input: [], store: false, stream: true },
            {
                fetchImpl: async () => new Response(JSON.stringify({ detail: 'Region not permitted.' }), {
                    status: 403,
                    headers: { 'content-type': 'application/json', 'x-request-id': 'req_403' },
                }),
                getAccessToken: async () => ({ accountId: 'acct-a', access: 'tok-ok' }),
            },
        );
        expect(detailResp.status).toBe(403);
        expect(await detailResp.json()).toMatchObject({ error: { message: 'Region not permitted.' } });

        // Account change during 401 refresh stops retrying with 409.
        const switchedResp = await requestPlanResponse(
            { user: {}, body: { stream: true }, signal: new AbortController().signal },
            { model: 'gpt-demo', input: [], store: false, stream: true },
            {
                fetchImpl: async () => new Response(null, { status: 401 }),
                getAccessToken: async (_user, rejected) => {
                    if (rejected) throw new ChatGPTAuthError('The ChatGPT account changed. Start a new request.', 409);
                    return { accountId: 'acct-a', access: 'tok-1' };
                },
            },
        );
        expect(switchedResp.status).toBe(409);

        // Pre-aborted signal rejects with AbortError via guardAbortedFetch before calling fetchImpl.
        const preAborted = new AbortController();
        preAborted.abort();
        let fetchCalled = false;
        await expect(requestPlanResponse(
            { user: {}, body: { stream: true }, signal: preAborted.signal },
            { model: 'gpt-demo', input: [], store: false, stream: true },
            {
                fetchImpl: async () => {
                    fetchCalled = true;
                    return new Response('ok');
                },
                getAccessToken: async () => ({ accountId: 'acct-a', access: 'tok-ok' }),
            },
        )).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchCalled).toBe(false);
    });

    test('normalizePlanResponse and collectPlanResponse handle mislabeled SSE, direct JSON, and terminal failure events', async () => {
        const ssePayload = sampleEvents.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
        for (const mime of [null, 'text/plain; charset=UTF-8', 'application/octet-stream', 'application/json']) {
            const resp = new Response(
                /** @type {any} */ (Readable.toWeb(Readable.from(['e', 'v', 'ent', ssePayload.slice(5, 24), ssePayload.slice(24)]))),
                { headers: mime ? { 'content-type': mime, 'x-request-id': 'req_mime' } : { 'x-request-id': 'req_mime' } },
            );
            const normalized = await normalizePlanResponse(resp);
            expect(normalized.headers.get('content-type')).toBe('text/event-stream');
            expect(normalized.headers.get('x-request-id')).toBe('req_mime');
            const collected = await collectPlanResponse(normalized);
            expect(collected.status).toBe(200);
            expect(await collected.json()).toEqual(sampleResult);
        }

        // Complete JSON returned directly (either bare response or response.completed envelope).
        for (const jsonValue of [sampleResult, sampleEvents[2]]) {
            const normalized = await normalizePlanResponse(new Response(JSON.stringify(jsonValue), {
                headers: { 'content-type': 'application/json' },
            }));
            expect(normalized.status).toBe(200);
            expect(normalized.headers.get('content-type')).toBe('application/json');
            expect(await normalized.json()).toEqual(sampleResult);
        }

        // Malformed / HTML / structured failure bodies.
        for (const [raw, expectedStatus] of [
            ['', 502],
            ['<html>broken proxy</html>', 502],
            ['{', 502],
            ['{"foo":"bar"}', 502],
            ['{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}', 429],
            ['{"error":{"code":"subscription_sharing_unsupported_capability","param":"temperature"}}', 400],
            ['{"error":{"type":"invalid_request_error"}}', 400],
        ]) {
            const rejected = await normalizePlanResponse(new Response(raw));
            expect(rejected.status).toBe(expectedStatus);
            const text = await rejected.text();
            expect(text).not.toContain('broken proxy');
        }
    });

    test('isAuthorizedPlanRequest and Express routes allow loopback and self-hosted same-origin requests while blocking cross-site traffic', async () => {
        const user = { profile: { handle: 'alice' }, directories: { root: '/tmp/data/alice' } };
        const baseReq = {
            user,
            headers: { host: '127.0.0.1:8000', origin: 'http://127.0.0.1:8000' },
            socket: { remoteAddress: '127.0.0.1' },
        };

        expect(isAuthorizedPlanRequest(baseReq)).toBe(true);
        // Self-hosted LAN / custom domain and reverse-proxy HTTPS same-origin requests are permitted for authenticated users.
        expect(isAuthorizedPlanRequest({
            user,
            headers: { host: '192.168.1.20:8000', origin: 'http://192.168.1.20:8000', 'sec-fetch-site': 'same-origin' },
            socket: { remoteAddress: '192.168.1.50' },
        })).toBe(true);
        expect(isAuthorizedPlanRequest({
            user,
            headers: {
                host: '127.0.0.1:8000',
                'x-forwarded-host': 'luker.home.arpa',
                'x-forwarded-proto': 'https',
                origin: 'https://luker.home.arpa',
                'sec-fetch-site': 'same-origin',
            },
            socket: { remoteAddress: '127.0.0.1' },
        })).toBe(true);

        // Rejects unauthenticated requests, mismatched origins, and cross-site fetch metadata.
        expect(isAuthorizedPlanRequest({ ...baseReq, user: null })).toBe(false);
        for (const badHeaders of [
            { origin: 'https://evil.invalid' },
            { origin: 'not-a-url' },
            { 'sec-fetch-site': 'cross-site' },
        ]) {
            expect(isAuthorizedPlanRequest({
                ...baseReq,
                headers: { ...baseReq.headers, ...badHeaders },
            })).toBe(false);
        }

        const { router, sendChatGPTModels } = createChatGPTRoutes({
            getStatus: async () => ({ connected: true, sharing: true, accounts: [], selected: '' }),
            startLogin: async () => ({ url: 'https://auth.openai.com/api/accounts/authorize?state=1' }),
            completeLogin: async (_u, callbackUrl) => ({ connected: true, sharing: true, maskedEmail: callbackUrl ? 'a***@ok' : '', accounts: [], selected: 'acct-1' }),
            switchAccount: async (_u, id) => ({ connected: true, sharing: true, selected: id, accounts: [] }),
            disconnect: async () => ({ connected: false, sharing: false, accounts: [], selected: '' }),
            listModels: async () => [{ id: 'gpt-plan', name: 'GPT Plan', object: 'model' }],
        });

        const app = express();
        app.use(express.json(), (req, _res, next) => { req.user = user; next(); });
        app.use('/api/luker-chatgpt', router);
        app.post('/api/test-models', sendChatGPTModels);

        const server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
            const port = server.address().port;
            const post = (route, body = {}, headers = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...headers },
                body: JSON.stringify(body),
            });

            for (const route of ['/api/luker-chatgpt/status', '/api/luker-chatgpt/login', '/api/luker-chatgpt/complete', '/api/luker-chatgpt/switch', '/api/luker-chatgpt/logout', '/api/test-models']) {
                expect((await post(route, {}, { origin: 'https://other.invalid' })).status).toBe(403);
            }

            const statusRes = await post('/api/luker-chatgpt/status');
            expect(statusRes.status).toBe(200);
            expect(statusRes.headers.get('cache-control')).toBe('no-store');
            expect(await statusRes.json()).toMatchObject({ connected: true, sharing: true });

            const completeRes = await post('/api/luker-chatgpt/complete', { callbackUrl: 'http://127.0.0.1:9999/auth/callback?code=c&state=s' });
            expect(completeRes.status).toBe(200);
            expect(await completeRes.json()).toMatchObject({ connected: true, sharing: true, maskedEmail: 'a***@ok' });

            const switchRes = await post('/api/luker-chatgpt/switch', { accountId: 'acct-2' });
            expect(switchRes.status).toBe(200);
            expect(await switchRes.json()).toMatchObject({ selected: 'acct-2' });

            const modelsRes = await post('/api/test-models');
            expect(modelsRes.status).toBe(200);
            expect(await modelsRes.json()).toEqual({
                data: [{ id: 'gpt-plan', name: 'GPT Plan', object: 'model' }],
            });
        } finally {
            server.close();
            server.closeAllConnections?.();
        }
    });
});
