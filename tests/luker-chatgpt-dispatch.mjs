// SPDX-License-Identifier: AGPL-3.0-or-later
// Run: node tests/luker-chatgpt-dispatch.mjs
// The real provider, relay, parser and Express routes, with no external traffic.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express from 'express';
import fetch, { Response } from 'node-fetch';
import { setConfigFilePath } from '../src/util.js';
import { createProtocolStreamParser } from '../public/scripts/lib/protocol-parser/index.js';

setConfigFilePath(fileURLToPath(new URL('../default/config.yaml', import.meta.url)));
const mock = code => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code) });
const runtime = new URL('../src/luker-chatgpt/runtime.js', import.meta.url).href;
const plan = new URL('../src/luker-chatgpt/responses.js', import.meta.url).href;
const hooks = registerHooks({
    resolve(specifier, context, next) {
        if (specifier === 'node-fetch' && context.parentURL === plan) {
            return mock(`export { Response } from '${import.meta.resolve('node-fetch')}';
                export default (...args) => globalThis.mockProvider(...args);`);
        }
        const resolved = next(specifier, context);
        if (resolved.url !== runtime) return resolved;
        return mock(`
            export class LoginError extends Error {}
            export const getChatGPTStatus = () => ({ connected: true, sharing: true });
            export const startChatGPTLogin = () => ({ url: "mock" });
            export const disconnectChatGPT = () => ({ connected: false });
            export const listChatGPTModels = () => [{ id: "test-model", object: "model" }];
            export const getChatGPTAccessToken = (_, rejected) => ({
                accountId: 'account-a', access: rejected?.accountId === 'account-a' && rejected?.access === 'synthetic' ? 'renewed' : 'synthetic',
            });`);
    },
});
const { router: chat, selectChatCompletionDispatch } = await import('../src/endpoints/backends/chat-completions.js');
const { router: account, isLocalPlanRequest } = await import('../src/luker-chatgpt/routes.js');
const { normalizePlanResponse } = await import(plan);
hooks.deregister();

const user = { profile: { handle: 'test' }, directories: { root: 'test' } };
const local = { user, headers: { host: '127.0.0.1:8000', origin: 'http://127.0.0.1:8000' }, socket: { remoteAddress: '127.0.0.1' } };
assert(isLocalPlanRequest(local));
assert(!isLocalPlanRequest({ ...local, socket: { remoteAddress: '192.0.2.1' } }));
for (const headers of [{ origin: 'https://other.invalid' }, { host: 'other.invalid' }, { 'x-forwarded-for': '127.0.0.1' }]) {
    assert(!isLocalPlanRequest({ ...local, headers: { ...local.headers, ...headers } }));
}
const body = {
    chat_completion_source: 'openai_responses', model: 'gpt-6.2-sol', responses_auth: 'chatgpt',
    temperature: 0.8, top_p: 0.5, max_tokens: 512, stream: true,
    responses_url: 'https://untrusted.invalid', custom_include_headers: 'Authorization: wrong',
    custom_include_body: 'store: true\nstream: false\nuser: example',
    messages: [{ role: 'system', content: 'Reply briefly.' }, { role: 'user', content: 'Reply LUKER_OK' }],
};
const app = express();
app.use(express.json(), (req, res, next) => { req.user = user; next(); });
app.use('/api/luker-chatgpt', account);
app.use('/api/backends/chat-completions', chat);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
    const root = 'http://127.0.0.1:' + server.address().port + '/api/';
    const post = (route, origin) => fetch(root + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body),
    });
    for (const route of ['luker-chatgpt/status', 'luker-chatgpt/login', 'luker-chatgpt/logout',
        'backends/chat-completions/status', 'backends/chat-completions/generate']) {
        assert.equal((await post(route, 'https://other.invalid')).status, 403);
    }
    const status = await post('luker-chatgpt/status');
    assert.equal(status.headers.get('cache-control'), 'no-store');
    assert.equal((await status.json()).sharing, true);
    assert.equal((await (await post('backends/chat-completions/status')).json()).data[0].id, 'test-model');
} finally {
    server.close();
    server.closeAllConnections();
}

const result = { object: 'response', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'LUKER_OK' }] }] };
const events = [
    { type: 'response.created', response: { status: 'in_progress', output: [] } },
    { type: 'response.output_text.delta', delta: 'LUKER_OK' },
    { type: 'response.completed', response: result },
];
let sent = [];
globalThis.mockProvider = async (url, opts) => {
    sent.push({ url, opts });
    if (sent.length === 1) return new Response('unauthorized', { status: 401 });
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''),
        { headers: { 'content-type': 'text/event-stream' } });
};
async function dispatch(data) {
    const chunks = [], inspect = [];
    let error, code, ended = false, apiKeyRead = false;
    await selectChatCompletionDispatch(data)({
        body: data, user, signal: new AbortController().signal,
        secrets: { read: () => { apiKeyRead = true; return 'dummy'; } },
        fetch: async (url, opts) => {
            assert.equal(url, 'https://api.openai.com/v1/responses');
            assert.equal(opts.headers.Authorization, 'Bearer dummy');
            return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
        },
        inspection: { start() {}, attach(...args) { inspect.push(args); }, fail(e) { error = e; } },
        emit: { error(e) { error = e; }, head(h) { code = h.status; }, chunk(v) { chunks.push(v); }, end() { ended = true; } },
    });
    if (error) throw error;
    assert.equal(code, 200);
    assert(ended);
    assert.equal(apiKeyRead, data.responses_auth !== 'chatgpt');
    assert(!/synthetic|renewed/.test(JSON.stringify(inspect)));
    return Buffer.concat(chunks).toString('utf8');
}
const text = await dispatch(body);
assert.equal(sent.length, 2);
assert.equal(sent[1].opts.headers.Authorization, 'Bearer renewed');
for (const { url, opts } of sent) {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(opts.redirect, 'error');
    const req = JSON.parse(opts.body);
    assert.equal(req.instructions, 'Reply briefly.');
    assert.equal(req.input.length, 1);
    assert.equal(req.stream, true);
    assert.equal(req.store, false);
    for (const key of ['temperature', 'top_p', 'user', 'max_output_tokens']) assert(!(key in req));
}
const parser = createProtocolStreamParser('openai_responses');
for (const frame of text.trim().split('\r\n\r\n')) parser.feedFrame(frame.slice(6));
assert.equal(parser.finish().text, 'LUKER_OK');
const quiet = await dispatch({ ...body, stream: false, tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] });
assert.equal(JSON.parse(sent[2].opts.body).input[0].type, 'additional_tools');
assert.deepEqual(JSON.parse(quiet), result);
const legacy = await dispatch({ chat_completion_source: 'openai_responses', model: body.model, messages: body.messages, stream: false });
assert.deepEqual(JSON.parse(legacy), result);
assert.equal(sent.length, 3);
const payload = events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
for (const mime of [null, 'text/plain; charset=UTF-8', 'application/octet-stream', 'application/json']) {
    let calls = 0;
    globalThis.mockProvider = async () => {
        calls++;
        return new Response(Readable.from(['e', 'v', 'ent', payload.slice(5, 28), payload.slice(28)]),
            { headers: mime ? { 'content-type': mime } : {} });
    };
    assert.equal(await dispatch(body), payload);
    assert.deepEqual(JSON.parse(await dispatch({ ...body, stream: false })), result);
    assert.equal(calls, 2);
}
for (const value of [result, events[2]]) {
    globalThis.mockProvider = async () => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    assert.deepEqual(JSON.parse(await dispatch(body)), result);
    assert.deepEqual(JSON.parse(await dispatch({ ...body, stream: false })), result);
}
for (const [text, status] of [['', 502], ['<html>broken</html>', 502], ['{', 502], ['{"foo":"bar"}', 502],
    ['{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}', 429], ['{"error":{"type":"invalid_request_error"}}', 400]]) {
    const rejected = await normalizePlanResponse(new Response(text));
    assert.equal(rejected.status, status);
    assert(!(await rejected.text()).includes('broken'));
}
console.log('PASS local routes, model mapping, request isolation, 401 retry, SSE, non-streaming, tools, API key');
