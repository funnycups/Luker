/**
 * substituteMacros opt-in tests for requestToolCallsWithRetry.
 *
 * The shared runner hardcodes a default of `substituteMacros: false`
 * because the iter-studio popups edit raw source text and must see
 * literal `{{...}}` templates. Callers that read resolved content —
 * e.g. the search agent reading chat text — opt in by passing
 * `substituteMacros: true`, which is forwarded to generateTask.
 */

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import {
    appendStandardToolRoundMessages,
    buildAssistantTurnMessage,
    buildPersistentToolHistoryMessages,
    createPersistentToolTurnMessage,
    executeToolTurn,
    normalizeToolCallRetryMax,
    requestToolCallsWithRetry,
    requestToolTurn,
    serializeToolResultContentPreferText,
    toolResult,
    validateToolCall,
    waitForRpmSlot,
} from '../../public/scripts/lib/iter-tool-calling.js';
import { TOOL_PROTOCOL_STYLE } from '../../public/scripts/lib/function-call-runtime.js';

const tools = [{
    type: 'function',
    function: {
        name: 'noop',
        description: 'Stub tool; never actually executed.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
}];

function makeContext() {
    return {
        generateTask: jest.fn(async () => ({
            assistantText: 'ok',
            toolCalls: [{ name: 'noop', args: {} }],
        })),
    };
}

describe('requestToolCallsWithRetry — substituteMacros opt-in', () => {
    test('forwards substituteMacros: true to generateTask when opted in', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools,
            includeAssistantText: true,
            substituteMacros: true,
        });
        expect(context.generateTask).toHaveBeenCalledTimes(1);
        expect(context.generateTask.mock.calls[0][0].substituteMacros).toBe(true);
    });

    test('defaults substituteMacros to false when omitted', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools,
            includeAssistantText: true,
        });
        expect(context.generateTask).toHaveBeenCalledTimes(1);
        expect(context.generateTask.mock.calls[0][0].substituteMacros).toBe(false);
        expect(context.generateTask.mock.calls[0][0].includeCharacterCard).toBe(true);
    });

    test('forwards promptContext, transientSessionId, onPreparedRequest, and explicit includeCharacterCard=false', async () => {
        const context = {
            ...makeContext(),
            isStreamingPresetEnabled: () => false,
        };
        const promptContext = { scope: 'preset', envelope: { version: 1 }, runtimeWorldInfo: {}, macroEnv: {} };
        const onPreparedRequest = jest.fn();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools,
            includeCharacterCard: false,
            promptContext,
            transientSessionId: '550e8400-e29b-41d4-a716-446655440000',
            onPreparedRequest,
        });
        expect(context.generateTask).toHaveBeenCalledTimes(1);
        expect(context.generateTask.mock.calls[0][0]).toMatchObject({
            includeCharacterCard: false,
            promptContext,
            transientSessionId: '550e8400-e29b-41d4-a716-446655440000',
            onPreparedRequest,
        });
    });

    test('forwards isolation options on the streaming preset path as well', async () => {
        const promptContext = { scope: 'chat', envelope: { version: 1 }, runtimeWorldInfo: {}, macroEnv: {} };
        const onPreparedRequest = jest.fn();
        const generateTaskStream = jest.fn(() => ({
            stream: (async function* () {
                yield { type: 'text', delta: 'ok' };
            })(),
            result: Promise.resolve({
                assistantText: 'ok',
                toolCalls: [{ name: 'noop', args: {} }],
            }),
        }));
        const context = {
            generateTask: jest.fn(),
            generateTaskStream,
            isStreamingPresetEnabled: () => true,
        };
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools,
            llmPresetName: 'StreamPreset',
            includeCharacterCard: false,
            promptContext,
            transientSessionId: '550e8400-e29b-41d4-a716-446655440000',
            onPreparedRequest,
        });
        expect(generateTaskStream).toHaveBeenCalledTimes(1);
        expect(generateTaskStream.mock.calls[0][0]).toMatchObject({
            includeCharacterCard: false,
            promptContext,
            transientSessionId: '550e8400-e29b-41d4-a716-446655440000',
            onPreparedRequest,
        });
    });
});

// ── Generic runner options ──────────────────────────────────────────────
// Defaults must reproduce the existing wire for every caller; memory-graph
// opts into a forced tool choice, empty-response tolerance, its own RPM
// bucket and a log label.

const WIRE_KEYS = [
    'abortSignal',
    'apiPresetName',
    'functionCallMode',
    'functionCallOptions',
    'includeCharacterCard',
    'llmPresetName',
    'runtimeWorldInfo',
    'substituteMacros',
    'taskMessages',
    'toolChoice',
    'tools',
    'worldInfoSource',
];

function makeQueuedContext(results) {
    const queue = [...results];
    return {
        generateTask: jest.fn(async () => queue.shift() ?? { assistantText: '', toolCalls: [] }),
    };
}

describe('requestToolCallsWithRetry — default wire', () => {
    test('omitting the new options keeps the existing generateTask payload', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, { tools });
        const opts = context.generateTask.mock.calls[0][0];
        expect(Object.keys(opts).sort()).toEqual(WIRE_KEYS);
        expect(opts.toolChoice).toBe('auto');
        expect(opts.functionCallMode).toBe('auto');
        expect(opts.functionCallOptions).toEqual({ protocolStyle: TOOL_PROTOCOL_STYLE.JSON_SCHEMA });
        expect(opts.runtimeWorldInfo).toEqual({});
        expect(opts.includeCharacterCard).toBe(true);
        expect(opts.worldInfoSource).toBe('none');
    });
});

describe('requestToolCallsWithRetry — toolChoice and requiredFunctionName', () => {
    test('passes a forced tool choice through to generateTask', async () => {
        const context = makeContext();
        const forced = { type: 'function', function: { name: 'noop' } };
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, { tools, toolChoice: forced });
        expect(context.generateTask.mock.calls[0][0].toolChoice).toEqual(forced);
    });

    test('adds requiredFunctionName to functionCallOptions when set', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, { tools, requiredFunctionName: 'noop' });
        expect(context.generateTask.mock.calls[0][0].functionCallOptions).toEqual({
            protocolStyle: TOOL_PROTOCOL_STYLE.JSON_SCHEMA,
            requiredFunctionName: 'noop',
        });
    });

    test('a blank requiredFunctionName leaves functionCallOptions untouched', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, { tools, requiredFunctionName: '   ' });
        expect(context.generateTask.mock.calls[0][0].functionCallOptions).toEqual({
            protocolStyle: TOOL_PROTOCOL_STYLE.JSON_SCHEMA,
        });
    });

    test('runner-only options never reach generateTask', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools,
            toolChoice: { type: 'function', function: { name: 'noop' } },
            requiredFunctionName: 'noop',
            allowEmptyResponse: true,
            rpmBucket: 'wire-check',
            logLabel: 'wire-check',
        });
        expect(Object.keys(context.generateTask.mock.calls[0][0]).sort()).toEqual(WIRE_KEYS);
    });
});

describe('requestToolCallsWithRetry — empty responses', () => {
    let warnSpy;
    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        warnSpy.mockRestore();
    });

    test('an empty response throws by default and is retried', async () => {
        const context = makeQueuedContext([]);
        await expect(requestToolCallsWithRetry(context, { rpmLimit: 0, toolCallRetryMax: 1 }, { tools }))
            .rejects.toThrow('Model response did not contain any matching tool calls.');
        expect(context.generateTask).toHaveBeenCalledTimes(2);
    });

    test('allowEmptyResponse returns an empty list after one request', async () => {
        const context = makeQueuedContext([]);
        const result = await requestToolCallsWithRetry(context, { rpmLimit: 0, toolCallRetryMax: 2 }, {
            tools,
            allowEmptyResponse: true,
        });
        expect(result).toEqual([]);
        expect(context.generateTask).toHaveBeenCalledTimes(1);
    });

    test('allowEmptyResponse with includeAssistantText returns an empty envelope', async () => {
        const context = makeQueuedContext([]);
        const result = await requestToolCallsWithRetry(context, { rpmLimit: 0, toolCallRetryMax: 2 }, {
            tools,
            allowEmptyResponse: true,
            includeAssistantText: true,
        });
        expect(result.toolCalls).toEqual([]);
        expect(result.assistantText).toBe('');
        expect(context.generateTask).toHaveBeenCalledTimes(1);
    });

    test('allowEmptyResponse also accepts text-only and filtered-out responses', async () => {
        const textOnly = makeQueuedContext([{ assistantText: 'The ledger has nothing new tonight.', toolCalls: [] }]);
        await expect(requestToolCallsWithRetry(textOnly, { rpmLimit: 0, toolCallRetryMax: 2 }, {
            tools,
            allowEmptyResponse: true,
        })).resolves.toEqual([]);
        expect(textOnly.generateTask).toHaveBeenCalledTimes(1);

        const filteredOut = makeQueuedContext([{ assistantText: '', toolCalls: [{ name: 'unlisted_tool', args: {} }] }]);
        await expect(requestToolCallsWithRetry(filteredOut, { rpmLimit: 0, toolCallRetryMax: 2 }, {
            tools,
            allowedNames: ['noop'],
            allowEmptyResponse: true,
        })).resolves.toEqual([]);
        expect(filteredOut.generateTask).toHaveBeenCalledTimes(1);
    });

    test('allowNoToolCalls still requires assistant text', async () => {
        const empty = makeQueuedContext([]);
        await expect(requestToolCallsWithRetry(empty, { rpmLimit: 0, toolCallRetryMax: 0 }, {
            tools,
            allowNoToolCalls: true,
        })).rejects.toThrow('Model response did not contain any matching tool calls.');

        const text = makeQueuedContext([{ assistantText: 'Charted and done.', toolCalls: [] }]);
        const result = await requestToolCallsWithRetry(text, { rpmLimit: 0, toolCallRetryMax: 0 }, {
            tools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(result.toolCalls).toEqual([]);
        expect(result.assistantText).toBe('Charted and done.');
    });
});

describe('requestToolCallsWithRetry — logLabel', () => {
    let warnSpy;
    beforeEach(() => {
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        warnSpy.mockRestore();
    });

    test('prefixes the retry warning with logLabel', async () => {
        const context = makeQueuedContext([
            { assistantText: '', toolCalls: [] },
            { assistantText: '', toolCalls: [{ name: 'noop', args: {} }] },
        ]);
        await requestToolCallsWithRetry(context, { rpmLimit: 0, toolCallRetryMax: 1 }, {
            tools,
            logLabel: 'memory_graph:extract',
        });
        expect(warnSpy.mock.calls[0][0]).toBe('[memory_graph:extract] Multi tool call request failed. Retrying (1/1)...');
    });

    test('defaults logLabel to iter-tool-calling', async () => {
        const context = makeQueuedContext([
            { assistantText: '', toolCalls: [] },
            { assistantText: '', toolCalls: [{ name: 'noop', args: {} }] },
        ]);
        await requestToolCallsWithRetry(context, { rpmLimit: 0, toolCallRetryMax: 1 }, { tools });
        expect(warnSpy.mock.calls[0][0]).toBe('[iter-tool-calling] Multi tool call request failed. Retrying (1/1)...');
    });
});

describe('waitForRpmSlot — buckets', () => {
    const settings = { rpmLimit: 1, toolCallRetryMax: 0 };

    beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2026-10-09T08:00:00Z') });
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    test('named buckets keep independent windows', async () => {
        await waitForRpmSlot(settings, null, 'bucket-iso-a');
        await waitForRpmSlot(settings, null, 'bucket-iso-b');
        let released = false;
        const pending = waitForRpmSlot(settings, null, 'bucket-iso-a').then(() => { released = true; });
        await jest.advanceTimersByTimeAsync(59_000);
        expect(released).toBe(false);
        await jest.advanceTimersByTimeAsync(1_200);
        await pending;
        expect(released).toBe(true);
    });

    test('omitting the bucket uses the shared default window', async () => {
        await waitForRpmSlot(settings, null);
        let released = false;
        const pending = waitForRpmSlot(settings, null, 'default').then(() => { released = true; });
        await jest.advanceTimersByTimeAsync(1_000);
        expect(released).toBe(false);
        await waitForRpmSlot(settings, null, 'bucket-iso-c');
        await jest.advanceTimersByTimeAsync(60_000);
        await pending;
        expect(released).toBe(true);
    });

    test('an aborted wait returns without taking a slot', async () => {
        const controller = new AbortController();
        controller.abort();
        await waitForRpmSlot(settings, controller.signal, 'bucket-iso-d');
        await waitForRpmSlot(settings, null, 'bucket-iso-d');
        let released = false;
        const pending = waitForRpmSlot(settings, null, 'bucket-iso-d').then(() => { released = true; });
        await jest.advanceTimersByTimeAsync(1_000);
        expect(released).toBe(false);
        await jest.advanceTimersByTimeAsync(60_000);
        await pending;
        expect(released).toBe(true);
    });

    test('requestToolCallsWithRetry throttles on its own rpmBucket', async () => {
        const context = makeContext();
        await requestToolCallsWithRetry(context, settings, { tools, rpmBucket: 'runner-iso-a' });
        await requestToolCallsWithRetry(context, settings, { tools, rpmBucket: 'runner-iso-b' });
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        const pending = requestToolCallsWithRetry(context, settings, { tools, rpmBucket: 'runner-iso-a' });
        await jest.advanceTimersByTimeAsync(1_000);
        expect(context.generateTask).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(60_000);
        await pending;
        expect(context.generateTask).toHaveBeenCalledTimes(3);
    });
});

describe('persistent tool turn native replay metadata', () => {
    test('preserves provider-native replay fields and call-level thought signatures through history rebuild', () => {
        const nativeParts = [
            { thought: true, text: 'plan', thoughtSignature: 'sig-part-1' },
            { functionCall: { name: 'noop', args: { x: 1 } }, thoughtSignature: 'sig-call-1' },
        ];
        const nativeContentBlocks = [
            { type: 'thinking', thinking: 'plan', signature: 'sig-claude-1' },
            { type: 'tool_use', id: 'call_native_1', name: 'noop', input: { x: 1 } },
        ];
        const responsesOutputItems = [
            { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc_blob' },
            { type: 'function_call', call_id: 'call_native_1', name: 'noop', arguments: '{"x":1}' },
        ];

        const persisted = createPersistentToolTurnMessage({
            assistantText: 'Running tool',
            reasoning: 'plan',
            signature: 'sig-claude-1',
            reasoningBlocks: [{ type: 'thinking', thinking: 'plan', signature: 'sig-claude-1' }],
            reasoningDetails: [{ type: 'reasoning.text', text: 'plan' }],
            nativeParts,
            nativeContentBlocks,
            responsesOutputItems,
            toolCalls: [{
                id: 'call_native_1',
                type: 'function',
                function: { name: 'noop', arguments: JSON.stringify({ x: 1 }) },
                signature: 'sig-call-1',
                extra_content: { google: { thought_signature: 'sig-call-1' } },
            }],
            toolResults: [{
                tool_call_id: 'call_native_1',
                content: JSON.stringify({ ok: true }),
            }],
        });

        const rebuilt = buildPersistentToolHistoryMessages([persisted]);
        expect(rebuilt).toHaveLength(2);
        expect(rebuilt[0]).toMatchObject({
            role: 'assistant',
            content: 'Running tool',
            reasoning: 'plan',
            signature: 'sig-claude-1',
            reasoning_blocks: [{ type: 'thinking', thinking: 'plan', signature: 'sig-claude-1' }],
            reasoning_details: [{ type: 'reasoning.text', text: 'plan' }],
            native_parts: nativeParts,
            native_content_blocks: nativeContentBlocks,
            responses_output_items: responsesOutputItems,
        });
        expect(rebuilt[0].tool_calls[0]).toMatchObject({
            id: 'call_native_1',
            signature: 'sig-call-1',
            extra_content: { google: { thought_signature: 'sig-call-1' } },
        });
        expect(rebuilt[1]).toMatchObject({
            role: 'tool',
            tool_call_id: 'call_native_1',
        });
    });
});

describe('requestToolTurn, buildAssistantTurnMessage, and executeToolTurn', () => {
    const readTool = {
        type: 'function',
        function: {
            name: 'wb_read_request',
            description: 'Read one request.',
            parameters: {
                type: 'object',
                properties: {
                    id: { type: 'string' },
                    include_tools: { type: 'boolean' },
                },
                required: ['id'],
                additionalProperties: false,
            },
        },
    };
    const listTool = {
        type: 'function',
        function: {
            name: 'wb_list_requests',
            description: 'List requests.',
            parameters: {
                type: 'object',
                properties: {
                    limit: { type: 'integer' },
                },
                required: [],
                additionalProperties: false,
            },
        },
    };

    test('requestToolTurn returns empty toolCalls without throwing or retrying', async () => {
        const context = makeQueuedContext([{ assistantText: 'Just prose.', toolCalls: [] }]);
        const turn = await requestToolTurn(context, { rpmLimit: 0, toolCallRetryMax: 2 }, {
            tools: [readTool],
        });
        expect(context.generateTask).toHaveBeenCalledTimes(1);
        expect(turn.assistantText).toBe('Just prose.');
        expect(turn.toolCalls).toEqual([]);
        expect(turn.reasoning).toBe('');
        expect(turn.signature).toBeNull();
        expect(turn.reasoningBlocks).toBeNull();
        expect(turn.reasoningDetails).toBeNull();
        expect(turn.nativeParts).toBeNull();
        expect(turn.nativeContentBlocks).toBeNull();
        expect(turn.responsesOutputItems).toBeNull();
    });

    test('requestToolTurn retries transport errors and immediately rethrows AbortError and capability_conflict', async () => {
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const onRetry = jest.fn();
        try {
            let calls = 0;
            const retryCtx = {
                generateTask: jest.fn(async () => {
                    calls += 1;
                    if (calls === 1) throw new Error('HTTP 502 Bad Gateway');
                    return { assistantText: '', toolCalls: [{ id: 'c1', name: 'wb_list_requests', args: {} }] };
                }),
            };
            const turn = await requestToolTurn(retryCtx, { rpmLimit: 0, toolCallRetryMax: 2 }, {
                tools: [listTool],
                onRetry,
            });
            expect(retryCtx.generateTask).toHaveBeenCalledTimes(2);
            expect(onRetry).toHaveBeenCalledTimes(1);
            expect(turn.toolCalls).toHaveLength(1);

            const capErr = Object.assign(new Error('Unsupported capability'), { code: 'capability_conflict' });
            const capCtx = { generateTask: jest.fn(async () => { throw capErr; }) };
            await expect(requestToolTurn(capCtx, { rpmLimit: 0, toolCallRetryMax: 2 }, { tools: [listTool] }))
                .rejects.toBe(capErr);
            expect(capCtx.generateTask).toHaveBeenCalledTimes(1);

            const ac = new AbortController();
            const abortErr = new DOMException('Aborted', 'AbortError');
            const abortCtx = {
                generateTask: jest.fn(async () => {
                    ac.abort();
                    throw abortErr;
                }),
            };
            await expect(requestToolTurn(abortCtx, { rpmLimit: 0, toolCallRetryMax: 2 }, {
                tools: [listTool],
                abortSignal: ac.signal,
            })).rejects.toThrow();
            expect(abortCtx.generateTask).toHaveBeenCalledTimes(1);
        } finally {
            warnSpy.mockRestore();
        }
    });

    test('requestToolTurn retains unknown tools and native replay envelopes without filtering, drops blank-name placeholders, and preserves non-object args', async () => {
        const nativeParts = [
            { functionCall: { id: 'c1', name: 'wb_list_requests', args: {} }, thoughtSignature: 'sig-1' },
            { functionCall: { id: 'c2', name: 'hallucinated_tool', args: {} }, thoughtSignature: 'sig-2' },
        ];
        const ctx1 = makeQueuedContext([{
            assistantText: '',
            toolCalls: [
                { id: 'c1', name: 'wb_list_requests', args: null },
                { id: 'c2', name: 'hallucinated_tool', args: ['bad'] },
            ],
            nativeParts,
        }]);
        const turn1 = await requestToolTurn(ctx1, { rpmLimit: 0 }, { tools: [listTool] });
        expect(turn1.toolCalls.map(c => c.name)).toEqual(['wb_list_requests', 'hallucinated_tool']);
        expect(turn1.toolCalls[0].args).toBeNull();
        expect(turn1.toolCalls[1].args).toEqual(['bad']);
        expect(turn1.nativeParts).toEqual(nativeParts);

        // Blank-name placeholder is stripped and mismatched native envelopes cleared.
        const ctx2 = makeQueuedContext([{
            assistantText: '',
            toolCalls: [
                { id: 'c_blank', name: '   ', args: {} },
                { id: 'c_ok', name: 'wb_list_requests', args: {} },
            ],
            nativeParts,
        }]);
        const turn2 = await requestToolTurn(ctx2, { rpmLimit: 0 }, { tools: [listTool] });
        expect(turn2.toolCalls.map(c => c.name)).toEqual(['wb_list_requests']);
        expect(turn2.nativeParts).toBeNull();
    });

    test('requestToolTurn deduplicates reservedToolCallIds and syncs native envelopes', async () => {
        const ctx = makeQueuedContext([{
            assistantText: '',
            toolCalls: [{ id: 'dup_1', name: 'wb_list_requests', args: {} }],
            nativeContentBlocks: [{ type: 'tool_use', id: 'dup_1', name: 'wb_list_requests', input: {} }],
        }]);
        const turn = await requestToolTurn(ctx, { rpmLimit: 0 }, {
            tools: [listTool],
            reservedToolCallIds: new Set(['dup_1']),
        });
        expect(turn.toolCalls[0].id).not.toBe('dup_1');
        expect(turn.nativeContentBlocks[0].id).toBe(turn.toolCalls[0].id);
    });

    test('buildAssistantTurnMessage preserves all 8 provider replay fields and safely replays {} for non-object args', () => {
        const turn = {
            assistantText: 'Inspecting.',
            reasoning: 'plan',
            signature: 'sig-turn',
            reasoningBlocks: [{ type: 'thinking', thinking: 'plan', signature: 'sig-turn' }],
            reasoningDetails: [{ type: 'reasoning.text', text: 'plan' }],
            nativeParts: [{ text: 'Inspecting.' }],
            nativeContentBlocks: [{ type: 'text', text: 'Inspecting.' }],
            responsesOutputItems: [{ type: 'reasoning', id: 'rs_1' }],
            toolCalls: [
                {
                    id: 'c1',
                    name: 'wb_read_request',
                    args: null,
                    signature: 'sig-call',
                    extra_content: { google: { thought_signature: 'sig-call' } },
                },
            ],
        };
        const msg = buildAssistantTurnMessage(turn);
        expect(msg).toEqual({
            role: 'assistant',
            content: 'Inspecting.',
            reasoning: 'plan',
            signature: 'sig-turn',
            reasoning_blocks: turn.reasoningBlocks,
            reasoning_details: turn.reasoningDetails,
            native_parts: turn.nativeParts,
            native_content_blocks: turn.nativeContentBlocks,
            responses_output_items: turn.responsesOutputItems,
            tool_calls: [{
                id: 'c1',
                type: 'function',
                function: { name: 'wb_read_request', arguments: '{}' },
                signature: 'sig-call',
                extra_content: { google: { thought_signature: 'sig-call' } },
            }],
        });

        const textOnly = buildAssistantTurnMessage(turn, { includeToolCalls: false });
        expect(textOnly.tool_calls).toBeUndefined();
        expect(textOnly.signature).toBe('sig-turn');
    });

    test('executeToolTurn executes valid siblings and emits per-call schema error for include_tools: null', async () => {
        const nativeParts = [
            { functionCall: { id: 'c1', name: 'wb_list_requests', args: { limit: 5 } }, thoughtSignature: 's1' },
            { functionCall: { id: 'c2', name: 'wb_read_request', args: { id: 'r1' } }, thoughtSignature: 's2' },
            { functionCall: { id: 'c3', name: 'wb_read_request', args: { id: 'r2', include_tools: null } }, thoughtSignature: 's3' },
        ];
        const turn = {
            assistantText: '',
            reasoning: '',
            signature: null,
            reasoningBlocks: null,
            reasoningDetails: null,
            nativeParts,
            nativeContentBlocks: null,
            responsesOutputItems: null,
            toolCalls: [
                { id: 'c1', name: 'wb_list_requests', args: { limit: 5 } },
                { id: 'c2', name: 'wb_read_request', args: { id: 'r1' } },
                { id: 'c3', name: 'wb_read_request', args: { id: 'r2', include_tools: null } },
            ],
        };
        const executed = [];
        const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(turn, {
            tools: [listTool, readTool],
            execute: async (call) => {
                executed.push(call.id);
                return { ok: true, id: call.id };
            },
        });

        expect(executed).toEqual(['c1', 'c2']);
        expect(assistantMessage.tool_calls).toHaveLength(3);
        expect(assistantMessage.native_parts).toEqual(nativeParts);
        expect(toolMessages).toHaveLength(3);
        expect(toolMessages.map(m => m.tool_call_id)).toEqual(['c1', 'c2', 'c3']);
        expect(outcomes[0].ok).toBe(true);
        expect(outcomes[1].ok).toBe(true);
        expect(outcomes[2]).toMatchObject({
            id: 'c3',
            ok: false,
            validationFailed: true,
        });
        expect(outcomes[2].error).toContain('expected type \'boolean\', got \'null\'');
        expect(JSON.parse(toolMessages[2].content).error).toContain('expected type \'boolean\', got \'null\'');
    });

    test('executeToolTurn handles unknown tool alongside valid sibling while keeping nativeParts intact', async () => {
        const nativeParts = [
            { functionCall: { id: 'c1', name: 'wb_list_requests', args: {} } },
            { functionCall: { id: 'c2', name: 'wb_nonexistent', args: {} } },
        ];
        const turn = {
            assistantText: '',
            nativeParts,
            toolCalls: [
                { id: 'c1', name: 'wb_list_requests', args: {} },
                { id: 'c2', name: 'wb_nonexistent', args: {} },
            ],
        };
        const executed = [];
        const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(turn, {
            tools: [listTool],
            execute: async (call) => {
                executed.push(call.name);
                return { items: [] };
            },
        });
        expect(executed).toEqual(['wb_list_requests']);
        expect(assistantMessage.native_parts).toEqual(nativeParts);
        expect(outcomes[1].validationFailed).toBe(true);
        expect(JSON.parse(toolMessages[1].content).error).toContain('Unknown tool \'wb_nonexistent\'');
    });

    test('executeToolTurn rethrows AbortError immediately and allows formatExecutionError to rethrow fatal bugs', async () => {
        const ac = new AbortController();
        const turn = {
            assistantText: '',
            toolCalls: [{ id: 'c1', name: 'wb_list_requests', args: {} }],
        };
        await expect(executeToolTurn(turn, {
            tools: [listTool],
            abortSignal: ac.signal,
            execute: async () => {
                ac.abort();
                throw new DOMException('Aborted', 'AbortError');
            },
        })).rejects.toThrow(/Aborted/);

        const fatal = new TypeError('internal bug');
        await expect(executeToolTurn(turn, {
            tools: [listTool],
            execute: async () => { throw fatal; },
            formatExecutionError: (err) => {
                if (err.code === 'RECOVERABLE') return { error: err.message };
                throw err;
            },
        })).rejects.toBe(fatal);

        expect(typeof validateToolCall).toBe('function');
    });

    test('appendStandardToolRoundMessages serializes array or non-object args as empty JSON object for strict providers', () => {
        const target = [];
        appendStandardToolRoundMessages(target, [
            { id: 'c_arr', name: 'wb_list_requests', args: ['bad'], result: { error: 'arguments must be a JSON object' } },
            { id: 'c_null', name: 'wb_list_requests', args: null, result: { error: 'arguments must be a JSON object' } },
        ], '');
        expect(target[0].role).toBe('assistant');
        expect(target[0].tool_calls[0].function.arguments).toBe('{}');
        expect(target[0].tool_calls[1].function.arguments).toBe('{}');
    });

    test('executeToolTurn and persistent tool history preserve toolResult() content parts', async () => {
        const parts = [
            { type: 'text', text: 'captured' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ];
        const { toolMessages, outcomes } = await executeToolTurn({
            assistantText: '',
            toolCalls: [{ id: 'c_img', name: 'wb_list_requests', args: {} }],
        }, {
            tools: [listTool],
            execute: async () => toolResult(parts),
        });

        expect(outcomes[0].ok).toBe(true);
        expect(outcomes[0].content).toEqual(parts);
        expect(toolMessages[0]).toEqual({
            role: 'tool',
            tool_call_id: 'c_img',
            content: parts,
        });

        const persistent = createPersistentToolTurnMessage({
            toolCalls: [{ id: 'c_img', type: 'function', function: { name: 'wb_list_requests', arguments: '{}' } }],
            toolResults: [{ tool_call_id: 'c_img', content: parts }],
        });
        expect(persistent.tool_results[0].content).toEqual(parts);
        const replayed = buildPersistentToolHistoryMessages([persistent]);
        expect(replayed.find(m => m.role === 'tool').content).toEqual(parts);
    });
});

describe('serializeToolResultContentPreferText', () => {
    test('returns non-empty toolResultText verbatim, pretty-prints objects otherwise, and handles strings/nullish', () => {
        expect(serializeToolResultContentPreferText({
            ok: true,
            toolResultText: '<simulation_result>Ash answers.</simulation_result>',
            extra: 1,
        })).toBe('<simulation_result>Ash answers.</simulation_result>');
        expect(serializeToolResultContentPreferText({ ok: true, count: 2 }))
            .toBe(JSON.stringify({ ok: true, count: 2 }, null, 2));
        const emptyText = { ok: true, toolResultText: '' };
        expect(serializeToolResultContentPreferText(emptyText)).toBe(JSON.stringify(emptyText, null, 2));
        expect(serializeToolResultContentPreferText('plain')).toBe('plain');
        expect(serializeToolResultContentPreferText(null)).toBe('');
        expect(serializeToolResultContentPreferText(undefined)).toBe('');
    });
});

describe('normalizeToolCallRetryMax and high retry counts', () => {
    test.each([
        [0, 7, 0],
        [3, 7, 3],
        [12, 7, 12],
        [250, 7, 250],
        [2.9, 7, 2],
        [-4, 7, 0],
        ['5', 7, 5],
        [' 11 ', 7, 11],
        ['', 7, 7],
        ['   ', 7, 7],
        [null, 7, 7],
        [undefined, 7, 7],
        ['many', 7, 7],
        [Number.NaN, 7, 7],
        [Number.POSITIVE_INFINITY, 7, 7],
    ])('normalizeToolCallRetryMax(%p, %p) → %p', (value, fallback, expected) => {
        expect(normalizeToolCallRetryMax(value, fallback)).toBe(expected);
    });

    test('requestToolCallsWithRetry and requestToolTurn honor retry counts above 10 and default to 0 retries when omitted', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const ctx1 = { generateTask: jest.fn(async () => ({ assistantText: '', toolCalls: [] })) };
            await expect(requestToolCallsWithRetry(ctx1, { rpmLimit: 0, toolCallRetryMax: 12 }, { tools }))
                .rejects.toThrow(/did not contain any matching tool calls/);
            expect(ctx1.generateTask).toHaveBeenCalledTimes(13);

            const ctx2 = { generateTask: jest.fn(async () => ({ assistantText: '', toolCalls: [] })) };
            await expect(requestToolCallsWithRetry(ctx2, { rpmLimit: 0, toolCallRetryMax: 1 }, { tools, retriesOverride: 11 }))
                .rejects.toThrow();
            expect(ctx2.generateTask).toHaveBeenCalledTimes(12);

            const ctx3 = { generateTask: jest.fn(async () => { throw new Error('network down'); }) };
            await expect(requestToolTurn(ctx3, { rpmLimit: 0, toolCallRetryMax: 11 }, { tools }))
                .rejects.toThrow(/network down/);
            expect(ctx3.generateTask).toHaveBeenCalledTimes(12);

            const ctx4 = { generateTask: jest.fn(async () => ({ assistantText: '', toolCalls: [] })) };
            await expect(requestToolCallsWithRetry(ctx4, { rpmLimit: 0 }, { tools })).rejects.toThrow();
            expect(ctx4.generateTask).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });
});
