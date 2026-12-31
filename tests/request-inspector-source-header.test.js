import { describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import supertest from 'supertest';

const mockNodeFetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: 'horde-job-1' }),
    text: async () => '{"id":"horde-job-1"}',
}));

jest.unstable_mockModule('../src/net/fetch.js', () => ({
    default: (...args) => mockNodeFetch(...args),
}));

const {
    completeInspection,
    router: inspectorRouter,
    startInspection,
} = await import('../src/request-inspector.js');
const { router: hordeRouter } = await import('../src/endpoints/horde.js');
const requestAttribution = await import('../public/scripts/lib/request-attribution.js');
const { requestToolTurn } = await import('../public/scripts/lib/iter-tool-calling.js');
const { dispatchToSender, generateTask, generateTaskStream } = await import('../public/scripts/generate-task.js');

function makeInspectorApp(handle) {
    const app = express();
    app.use((req, _res, next) => {
        req.user = { profile: { handle } };
        next();
    });
    app.use('/api/request-inspector', inspectorRouter);
    return app;
}

describe('Deterministic X-Luker-Request-Source attribution', () => {
    test('requestSourceHeaders exports canonical header name and validates input', () => {
        expect(requestAttribution.REQUEST_SOURCE_HEADER).toBe('X-Luker-Request-Source');
        expect(typeof requestAttribution.requestSourceHeaders).toBe('function');
        expect(requestAttribution.requestSourceHeaders(undefined)).toEqual({});
        expect(requestAttribution.requestSourceHeaders('')).toEqual({});
        expect(requestAttribution.requestSourceHeaders('workbench-agent')).toEqual({
            'X-Luker-Request-Source': 'workbench-agent',
        });
    });

    test('attribute() gives top precedence to explicitSource regardless of prompt language, tool absence, or message count', () => {
        const entry = {
            id: 'req-1',
            type: 'chat',
            explicitSource: 'workbench-agent',
            messageCount: 12,
            fullMessages: [
                { role: 'system', content: 'You are a memory recall planner. Summarize the conversation in English.' },
                { role: 'user', content: 'Hello without any workbench keywords or tools.' },
            ],
        };
        const result = requestAttribution.attribute(entry, { mainReplyIds: new Set(['req-1']) });
        expect(result).toMatchObject({
            kind: 'workbench',
            source: 'workbench-agent',
            guessed: false,
        });
        expect(typeof result.label).toBe('string');
        expect(result.label.length).toBeGreaterThan(0);
    });

    test('startInspection captures x-luker-request-source via req.get onto entry.explicitSource and exposes deterministic attribution', async () => {
        const handle = `ri-src-header-${Date.now()}`;
        const req = {
            user: { profile: { handle } },
            get(name) {
                return String(name).toLowerCase() === 'x-luker-request-source' ? 'workbench-agent' : undefined;
            },
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-5',
                messages: [
                    { role: 'system', content: 'Summarize previous tool exchanges in English.' },
                    { role: 'user', content: 'No tools here.' },
                ],
            },
        };

        startInspection(req);
        completeInspection(req, {
            choices: [{ message: { content: 'Summary text.' }, finish_reason: 'stop' }],
        });

        const app = makeInspectorApp(handle);
        const listRes = await supertest(app).get('/api/request-inspector/list');
        expect(listRes.status).toBe(200);
        expect(listRes.body).toHaveLength(1);
        expect(listRes.body[0].explicitSource).toBe('workbench-agent');
        expect(listRes.body[0].attribution).toMatchObject({
            kind: 'workbench',
            source: 'workbench-agent',
            guessed: false,
        });

        const searchRes = await supertest(app).get('/api/request-inspector/list?q=workbench-agent');
        expect(searchRes.status).toBe(200);
        expect(searchRes.body).toHaveLength(1);
        expect(searchRes.body[0].id).toBe(req.__inspectorId);

        const detailRes = await supertest(app).get(`/api/request-inspector/${encodeURIComponent(req.__inspectorId)}`);
        expect(detailRes.status).toBe(200);
        expect(detailRes.body.explicitSource).toBe('workbench-agent');
        expect(detailRes.body.attribution).toMatchObject({
            kind: 'workbench',
            source: 'workbench-agent',
            guessed: false,
        });
    });

    test('plumbs requestSource end-to-end from requestToolTurn -> generateTask/generateTaskStream -> sendOpenAIRequest and non-OpenAI fetchImpl', async () => {
        // 1. requestToolTurn -> context.generateTask
        const seenGenerateTaskOpts = [];
        const fakeCtx = {
            isStreamingPresetEnabled: () => false,
            generateTask: jest.fn(async (opts) => {
                seenGenerateTaskOpts.push(opts);
                return { assistantText: 'done', toolCalls: [] };
            }),
        };
        await requestToolTurn(fakeCtx, {}, {
            taskMessages: [{ role: 'user', content: 'hi' }],
            tools: [{ type: 'function', function: { name: 'wb_read', parameters: { type: 'object', properties: {} } } }],
            requestSource: 'workbench-agent',
        });
        expect(seenGenerateTaskOpts).toHaveLength(1);
        expect(seenGenerateTaskOpts[0].requestSource).toBe('workbench-agent');

        // 2. generateTask (OpenAI) -> sendOpenAIRequest
        const sendOpenAIRequest = jest.fn(async () => ({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }));
        await generateTask({
            taskMessages: [{ role: 'user', content: 'compact' }],
            substituteMacros: false,
            requestSource: 'workbench-agent',
            activity: false,
        }, {
            _injected: {
                profileResolver: () => ({ requestApi: 'openai', apiSettingsOverride: null }),
                builder: ({ messages }) => messages,
                senders: { sendOpenAIRequest, getOpenAiRuntime: () => ({ oai_settings: { stream_openai: false } }) },
                regexOutputApplier: (text) => text,
            },
        });
        expect(sendOpenAIRequest).toHaveBeenCalledTimes(1);
        expect(sendOpenAIRequest.mock.calls[0][3].requestSource).toBe('workbench-agent');

        // 3. generateTaskStream (OpenAI) -> sendOpenAIRequest
        const sendOpenAIStream = jest.fn(async () => async function* () {
            yield { text: 'streamed', toolCalls: [], state: { finishReason: 'stop' } };
        });
        const { stream, result } = generateTaskStream({
            taskMessages: [{ role: 'user', content: 'hello' }],
            substituteMacros: false,
            requestSource: 'workbench-agent',
            activity: false,
        }, {
            _injected: {
                profileResolver: () => ({ requestApi: 'openai', apiSettingsOverride: null }),
                builder: ({ messages }) => messages,
                senders: { sendOpenAIRequest: sendOpenAIStream },
                regexOutputApplier: (text) => text,
            },
        });
        const streamChunks = [];
        for await (const chunk of stream) {
            streamChunks.push(chunk);
        }
        await result;
        expect(streamChunks.length).toBeGreaterThan(0);
        expect(sendOpenAIStream).toHaveBeenCalledTimes(1);
        expect(sendOpenAIStream.mock.calls[0][3].requestSource).toBe('workbench-agent');

        // 4. Non-OpenAI dispatchToSender -> fetchImpl carries X-Luker-Request-Source
        const fetchCalls = [];
        await dispatchToSender({
            requestApi: 'textgenerationwebui',
            payload: 'prompt text',
            requestSource: 'workbench-agent',
        }, {
            senders: {
                getTextGenGenerationData: async (prompt) => ({ prompt }),
                getGenerateUrl: () => '/api/backends/text-completions/generate',
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                fetchImpl: async (url, init) => {
                    fetchCalls.push({ url, headers: init.headers });
                    return { ok: true, json: async () => ({ results: [{ text: 'ok' }] }) };
                },
            },
        });
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].headers['X-Luker-Request-Source']).toBe('workbench-agent');

        // 5. Horde /generate-text route captures X-Luker-Request-Source in request inspector
        const hordeHandle = `ri-horde-src-${Date.now()}`;
        const hordeApp = express();
        hordeApp.use(express.json());
        hordeApp.use((req, _res, next) => {
            req.user = { profile: { handle: hordeHandle }, directories: { root: '/tmp/ri-horde' } };
            next();
        });
        hordeApp.use('/api/horde', hordeRouter);
        hordeApp.use('/api/request-inspector', inspectorRouter);

        const hordeRes = await supertest(hordeApp)
            .post('/api/horde/generate-text')
            .set('X-Luker-Request-Source', 'workbench-agent')
            .send({
                prompt: 'Inspect horde attribution.',
                models: ['aphrodite/test-model'],
                params: { max_length: 64 },
            });
        expect(hordeRes.status).toBe(200);
        expect(mockNodeFetch).toHaveBeenCalledTimes(1);

        const hordeList = await supertest(hordeApp).get('/api/request-inspector/list');
        expect(hordeList.status).toBe(200);
        expect(hordeList.body).toHaveLength(1);
        expect(hordeList.body[0]).toMatchObject({
            explicitSource: 'workbench-agent',
            attribution: {
                kind: 'workbench',
                source: 'workbench-agent',
                guessed: false,
            },
        });
    });

    test('attributes explicit card-app-studio source deterministically', () => {
        const explicit = requestAttribution.attribute({
            id: 'req-card-app',
            type: 'chat',
            explicitSource: 'card-app-studio',
            fullMessages: [{ role: 'user', content: 'hello' }],
        });
        expect(explicit).toEqual({
            kind: 'card-app',
            source: 'card-app-studio',
            label: 'CardApp Studio',
            guessed: false,
        });
    });
});
