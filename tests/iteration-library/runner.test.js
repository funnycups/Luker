/**
 * iteration-library/runner is a thin re-export of lib/iter-tool-calling
 * and lib/abort-utils. The test asserts identity (same function references)
 * so a future rename or accidental drop of an export is caught.
 *
 * Behavioral coverage for `requestToolCallsWithRetry` lives here too,
 * covering the contract that downstream runtimes (spec / agenda / loop)
 * depend on — notably that `reasoning` (API reasoning_content, e.g.
 * Claude thinking or OpenAI o1) is surfaced alongside `assistantText`
 * so per-turn entries can capture both fields independently.
 */

import { describe, test, expect, jest } from '@jest/globals';
import * as runner from '../../public/scripts/iteration-library/runner.js';
import * as iterToolCalling from '../../public/scripts/lib/iter-tool-calling.js';
import * as abortUtils from '../../public/scripts/lib/abort-utils.js';

describe('iteration-library/runner — public surface', () => {
    test('LLM primitives identity-match lib/iter-tool-calling exports', () => {
        expect(typeof runner.requestToolTurn).toBe('function');
        expect(typeof runner.executeToolTurn).toBe('function');
        expect(typeof runner.buildAssistantTurnMessage).toBe('function');
        expect(typeof runner.validateToolCall).toBe('function');
        expect(runner.requestToolTurn).toBe(iterToolCalling.requestToolTurn);
        expect(runner.executeToolTurn).toBe(iterToolCalling.executeToolTurn);
        expect(runner.buildAssistantTurnMessage).toBe(iterToolCalling.buildAssistantTurnMessage);
        expect(runner.validateToolCall).toBe(iterToolCalling.validateToolCall);
        expect(runner.requestToolCallsWithRetry).toBe(iterToolCalling.requestToolCallsWithRetry);
        expect(runner.buildExecutionToolCalls).toBe(iterToolCalling.buildExecutionToolCalls);
        expect(runner.buildPendingToolResults).toBe(iterToolCalling.buildPendingToolResults);
        expect(runner.makeAiIterationMessageId).toBe(iterToolCalling.makeAiIterationMessageId);
        expect(runner.collectIterToolCallIds).toBe(iterToolCalling.collectIterToolCallIds);
    });

    test('abortUtils namespace re-exports lib/abort-utils', () => {
        // identity-check whatever the abort-utils module actually exports
        for (const key of Object.keys(abortUtils)) {
            expect(runner.abortUtils[key]).toBe(abortUtils[key]);
        }
        expect(Object.keys(runner.abortUtils).length).toBeGreaterThan(0);
    });
});

describe('requestToolCallsWithRetry — reasoning propagation', () => {
    // The simplest tool definition that satisfies the "tools are required"
    // guard. Tests below use `allowNoToolCalls: true` and stub generateTask
    // to return no tool calls so the wrapper takes the assistant-text
    // branch without engaging the JSON-schema validator.
    const dummyTools = [{
        type: 'function',
        function: {
            name: 'noop',
            description: 'Stub tool; never actually called.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    }];

    function makeContext(generateTaskResult) {
        return {
            generateTask: jest.fn().mockResolvedValue(generateTaskResult),
        };
    }

    test('propagates reasoning string from generateTask result', async () => {
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            reasoning: 'I was thinking...',
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned).toEqual({
            toolCalls: [],
            assistantText: 'hi',
            rawAssistantText: 'hi',
            reasoning: 'I was thinking...',
            // Absent reasoningBlocks / reasoningDetails on the generateTask
            // result default to null (per iter-tool-calling contract). Pin
            // the default so we notice if it drifts to `[]` or `undefined`.
            reasoningBlocks: null,
            reasoningDetails: null,
        });
    });

    test('defaults reasoning to empty string when missing on result', async () => {
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            // no reasoning field
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned).toEqual({
            toolCalls: [],
            assistantText: 'hi',
            rawAssistantText: 'hi',
            reasoning: '',
            reasoningBlocks: null,
            reasoningDetails: null,
        });
        // Explicit string-ness check — downstream consumers shouldn't
        // need to defend against undefined / null.
        expect(typeof returned.reasoning).toBe('string');
    });

    test('propagates non-empty reasoningBlocks / reasoningDetails arrays', async () => {
        // Claude multi-block reasoning + OpenRouter reasoning_details are
        // piped through generateTask → iter-tool-calling verbatim so
        // downstream consumers can replay them on later turns. Empty
        // arrays or non-array values collapse to null so consumers only
        // ever see "real array with data" or "null".
        const blocks = [{ type: 'thinking', text: 'step 1', signature: 'sig' }];
        const details = [{ type: 'reasoning.summary', summary: [{ type: 'text', text: 'sum' }] }];
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            reasoningBlocks: blocks,
            reasoningDetails: details,
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned.reasoningBlocks).toEqual(blocks);
        expect(returned.reasoningDetails).toEqual(details);
    });

    test('collapses empty reasoningBlocks / reasoningDetails arrays to null', async () => {
        const context = makeContext({
            assistantText: 'hi',
            toolCalls: [],
            reasoningBlocks: [],
            reasoningDetails: [],
        });
        const returned = await runner.requestToolCallsWithRetry(context, { rpmLimit: 0 }, {
            tools: dummyTools,
            allowNoToolCalls: true,
            includeAssistantText: true,
        });
        expect(returned.reasoningBlocks).toBeNull();
        expect(returned.reasoningDetails).toBeNull();
    });
});

describe('requestToolCallsWithRetry — per-round observer callbacks', () => {
    const makeTool = (name) => ({
        type: 'function',
        function: { name, description: `Fixture ${name}`, parameters: { type: 'object', additionalProperties: true } },
    });
    const TOOLS = ['do_a', 'do_b', 'do_c', 'ctrl_continue', 'ctrl_finalize', 'continue', 'finalize_step'].map(makeTool);
    const SETTINGS = { toolCallRetryMax: 0, rpmLimit: 0 };
    const makeCtx = (result) => ({
        generateTask: jest.fn(async () => result),
        generateTaskStream: jest.fn(() => ({ result: Promise.resolve(result) })),
    });

    test('preserves return shape without callbacks and fires onAssistantText/onToolCall/onControlCall', async () => {
        const plain = await runner.requestToolCallsWithRetry(
            makeCtx({ toolCalls: [{ name: 'do_a', args: { x: 1 } }], assistantText: 'hello' }),
            SETTINGS,
            { tools: TOOLS },
        );
        expect(plain).toHaveLength(1);
        expect(plain[0]).toMatchObject({ name: 'do_a', args: { x: 1 } });

        const onAssistantText = jest.fn();
        const onToolCall = jest.fn();
        const onControlCall = jest.fn();
        await runner.requestToolCallsWithRetry(
            makeCtx({
                toolCalls: [
                    { name: 'do_a', args: { i: 1 } },
                    { name: 'ctrl_continue', args: {} },
                    { name: 'ctrl_finalize', args: {} },
                ],
                assistantText: 'thinking out loud',
            }),
            SETTINGS,
            {
                tools: TOOLS,
                onAssistantText,
                onToolCall,
                onControlCall,
                isControlCall: (tc) => tc.name === 'ctrl_continue' || tc.name === 'ctrl_finalize',
            },
        );
        expect(onAssistantText).toHaveBeenCalledWith('thinking out loud');
        expect(onToolCall.mock.calls.map(c => c[0].name)).toEqual(['do_a']);
        expect(onControlCall.mock.calls.map(c => c[0].name)).toEqual(['ctrl_continue', 'ctrl_finalize']);

        const onTextEmpty = jest.fn();
        const onAllTool = jest.fn();
        const onNoCtrl = jest.fn();
        await runner.requestToolCallsWithRetry(
            makeCtx({ toolCalls: [{ name: 'do_a', args: {} }, { name: 'continue', args: {} }], assistantText: '' }),
            SETTINGS,
            { tools: TOOLS, onAssistantText: onTextEmpty, onToolCall: onAllTool, onControlCall: onNoCtrl },
        );
        expect(onTextEmpty).not.toHaveBeenCalled();
        expect(onAllTool).toHaveBeenCalledTimes(2);
        expect(onNoCtrl).not.toHaveBeenCalled();
    });

    test('throwing observer callbacks do not derail the runner', async () => {
        const onAssistantText = jest.fn(() => { throw new Error('boom1'); });
        const onToolCall = jest.fn(() => { throw new Error('boom2'); });
        const onControlCall = jest.fn(() => { throw new Error('boom3'); });
        const result = await runner.requestToolCallsWithRetry(
            makeCtx({
                toolCalls: [{ name: 'do_a', args: { ok: true } }, { name: 'ctrl_continue', args: {} }],
                assistantText: 'pondering',
            }),
            SETTINGS,
            {
                tools: TOOLS,
                onAssistantText,
                onToolCall,
                onControlCall,
                isControlCall: (tc) => tc.name === 'ctrl_continue',
            },
        );
        expect(result).toHaveLength(2);
        expect(onAssistantText).toHaveBeenCalledTimes(1);
        expect(onToolCall).toHaveBeenCalledTimes(1);
        expect(onControlCall).toHaveBeenCalledTimes(1);
    });
});

describe('requestToolCallsWithRetry — onFirstChunk callback', () => {
    const dummyTools = [{
        type: 'function',
        function: {
            name: 'noop',
            description: 'Stub tool.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    }];

    const makeStreamingContext = (chunks, terminalResult, streamEnabled = true) => ({
        generateTask: jest.fn().mockRejectedValue(new Error('should not be called when streaming')),
        isStreamingPresetEnabled: jest.fn(() => streamEnabled),
        generateTaskStream: jest.fn(() => {
            const stream = (async function* () {
                for (const c of chunks) yield c;
            })();
            return { stream, result: Promise.resolve(terminalResult) };
        }),
    });

    test('fires once on first text or reasoning chunk, and stream path matches non-stream return shape', async () => {
        const blocks = [{ type: 'thinking', text: 'think', signature: 's' }];
        const details = [{ type: 'reasoning.summary', summary: [{ type: 'text', text: 't' }] }];
        const onFirstChunk = jest.fn();
        const returned = await runner.requestToolCallsWithRetry(
            makeStreamingContext(
                [{ type: 'reasoning', delta: 'think' }, { type: 'text', delta: 'hi' }],
                { assistantText: 'hi', toolCalls: [], reasoning: 'think', reasoningBlocks: blocks, reasoningDetails: details },
            ),
            { rpmLimit: 0 },
            { tools: dummyTools, allowNoToolCalls: true, includeAssistantText: true, onFirstChunk },
        );
        expect(onFirstChunk).toHaveBeenCalledTimes(1);
        expect(returned).toEqual({
            toolCalls: [],
            assistantText: 'hi',
            rawAssistantText: 'hi',
            reasoning: 'think',
            reasoningBlocks: blocks,
            reasoningDetails: details,
        });
    });

    test('does not fire on non-streaming or disabled-stream paths, and swallows callback errors', async () => {
        const onFirstChunk = jest.fn();
        await runner.requestToolCallsWithRetry(
            { generateTask: jest.fn().mockResolvedValue({ assistantText: 'a', toolCalls: [] }) },
            { rpmLimit: 0 },
            { tools: dummyTools, allowNoToolCalls: true, includeAssistantText: true, onFirstChunk },
        );
        expect(onFirstChunk).not.toHaveBeenCalled();

        const disabledCtx = {
            isStreamingPresetEnabled: jest.fn(() => false),
            generateTaskStream: jest.fn(() => { throw new Error('should not be called'); }),
            generateTask: jest.fn().mockResolvedValue({ assistantText: 'x', toolCalls: [] }),
        };
        await runner.requestToolCallsWithRetry(
            disabledCtx,
            { rpmLimit: 0 },
            { tools: dummyTools, allowNoToolCalls: true, includeAssistantText: true, onFirstChunk, llmPresetName: 'p' },
        );
        expect(onFirstChunk).not.toHaveBeenCalled();
        expect(disabledCtx.generateTask).toHaveBeenCalledTimes(1);

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const throwing = jest.fn(() => { throw new Error('boom'); });
            const res = await runner.requestToolCallsWithRetry(
                makeStreamingContext([{ type: 'text', delta: 'x' }], { assistantText: 'x', toolCalls: [] }),
                { rpmLimit: 0 },
                { tools: dummyTools, allowNoToolCalls: true, includeAssistantText: true, onFirstChunk: throwing },
            );
            expect(res.assistantText).toBe('x');
            expect(throwing).toHaveBeenCalledTimes(1);
        } finally {
            warnSpy.mockRestore();
        }
    });
});
