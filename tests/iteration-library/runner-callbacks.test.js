/**
 * Verifies `requestToolCallsWithRetry` per-round observer callbacks:
 *   - `onAssistantText(text)` fires once if non-empty text was produced
 *   - `onToolCall(call)` fires once per non-control tool call, in order
 *   - `onControlCall(call)` fires when `isControlCall(toolCall)` returns truthy;
 *     without a predicate every call routes to `onToolCall`.
 *
 * Uses the real `function-call-runtime.js` validator against matching schemas
 * in `TOOLS`, with only the external `context.generateTask` boundary stubbed.
 */
import { describe, test, expect, jest } from '@jest/globals';
import { requestToolCallsWithRetry } from '../../public/scripts/lib/iter-tool-calling.js';

function makeContext(result) {
    return {
        generateTask: jest.fn(async () => result),
        generateTaskStream: jest.fn(() => ({ result: Promise.resolve(result) })),
    };
}

function makeTool(name, parameters = { type: 'object', additionalProperties: true }) {
    return {
        type: 'function',
        function: {
            name,
            description: `Fixture tool ${name}`,
            parameters,
        },
    };
}

const TOOLS = [
    makeTool('do_a'),
    makeTool('do_b'),
    makeTool('do_c'),
    makeTool('ctrl_continue'),
    makeTool('ctrl_finalize'),
    makeTool('continue'),
    makeTool('finalize_step'),
];

const SETTINGS = { toolCallRetryMax: 0, rpmLimit: 0 };

describe('requestToolCallsWithRetry — per-round callbacks', () => {
    test('no callbacks → preserves existing return shape (back-compat)', async () => {
        const ctx = makeContext({
            toolCalls: [{ name: 'do_a', args: { x: 1 } }],
            assistantText: 'hello',
        });
        const result = await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
        });
        expect(Array.isArray(result)).toBe(true);
        expect(result).toHaveLength(1);
        expect(result[0].name).toBe('do_a');
        expect(result[0].args).toEqual({ x: 1 });
    });

    test('onAssistantText fires once on non-empty assistantText', async () => {
        const onAssistantText = jest.fn();
        const ctx = makeContext({
            toolCalls: [{ name: 'do_a', args: {} }],
            assistantText: 'thinking out loud',
        });
        await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onAssistantText,
        });
        expect(onAssistantText).toHaveBeenCalledTimes(1);
        expect(onAssistantText).toHaveBeenCalledWith('thinking out loud');
    });

    test('onAssistantText does NOT fire when assistantText is empty', async () => {
        const onAssistantText = jest.fn();
        const ctx = makeContext({
            toolCalls: [{ name: 'do_a', args: {} }],
            assistantText: '',
        });
        await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onAssistantText,
        });
        expect(onAssistantText).not.toHaveBeenCalled();
    });

    test('onToolCall fires once per non-control call in array order', async () => {
        const onToolCall = jest.fn();
        const ctx = makeContext({
            toolCalls: [
                { name: 'do_a', args: { i: 1 } },
                { name: 'do_b', args: { i: 2 } },
                { name: 'do_c', args: { i: 3 } },
            ],
            assistantText: '',
        });
        await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onToolCall,
        });
        expect(onToolCall).toHaveBeenCalledTimes(3);
        expect(onToolCall.mock.calls[0][0].name).toBe('do_a');
        expect(onToolCall.mock.calls[1][0].name).toBe('do_b');
        expect(onToolCall.mock.calls[2][0].name).toBe('do_c');
    });

    test('onControlCall fires when isControlCall predicate returns true; onToolCall does NOT', async () => {
        const onToolCall = jest.fn();
        const onControlCall = jest.fn();
        const isControlCall = (tc) => (
            tc.name === 'ctrl_continue'
            || tc.name === 'ctrl_finalize'
        );
        const ctx = makeContext({
            toolCalls: [
                { name: 'do_a', args: {} },
                { name: 'ctrl_continue', args: {} },
                { name: 'ctrl_finalize', args: {} },
            ],
            assistantText: '',
        });
        await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onToolCall,
            onControlCall,
            isControlCall,
        });
        expect(onToolCall).toHaveBeenCalledTimes(1);
        expect(onToolCall.mock.calls[0][0].name).toBe('do_a');
        expect(onControlCall).toHaveBeenCalledTimes(2);
        expect(onControlCall.mock.calls.map(c => c[0].name)).toEqual([
            'ctrl_continue',
            'ctrl_finalize',
        ]);
    });

    test('without isControlCall predicate, every call routes to onToolCall', async () => {
        const onToolCall = jest.fn();
        const onControlCall = jest.fn();
        const ctx = makeContext({
            toolCalls: [
                { name: 'do_a', args: {} },
                { name: 'continue', args: {} },
                { name: 'finalize_step', args: {} },
            ],
            assistantText: '',
        });
        await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onToolCall,
            onControlCall,
        });
        expect(onToolCall).toHaveBeenCalledTimes(3);
        expect(onControlCall).not.toHaveBeenCalled();
    });

    test('a throwing onToolCall / onAssistantText does not break the runner', async () => {
        const onAssistantText = jest.fn(() => { throw new Error('boom1'); });
        const onToolCall = jest.fn(() => { throw new Error('boom2'); });
        const ctx = makeContext({
            toolCalls: [{ name: 'do_a', args: { ok: true } }],
            assistantText: 'whatever',
        });
        const result = await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onAssistantText,
            onToolCall,
        });
        expect(Array.isArray(result)).toBe(true);
        expect(result).toHaveLength(1);
        expect(result[0].args).toEqual({ ok: true });
        expect(onAssistantText).toHaveBeenCalledTimes(1);
        expect(onToolCall).toHaveBeenCalledTimes(1);
    });

    test('a throwing onControlCall does not break the runner; onAssistantText still fires', async () => {
        const onAssistantText = jest.fn();
        const onToolCall = jest.fn();
        const onControlCall = jest.fn(() => { throw new Error('boom_ctrl'); });
        const ctx = makeContext({
            toolCalls: [
                { name: 'do_a', args: { ok: true } },
                { name: 'ctrl_continue', args: { action: 'continue' } },
            ],
            assistantText: 'pondering',
        });
        const result = await requestToolCallsWithRetry(ctx, SETTINGS, {
            tools: TOOLS,
            onAssistantText,
            onToolCall,
            onControlCall,
            isControlCall: (tc) => tc.name === 'ctrl_continue',
        });
        expect(Array.isArray(result)).toBe(true);
        expect(result).toHaveLength(2);
        expect(onAssistantText).toHaveBeenCalledTimes(1);
        expect(onAssistantText).toHaveBeenCalledWith('pondering');
        expect(onToolCall).toHaveBeenCalledTimes(1);
        expect(onToolCall.mock.calls[0][0].name).toBe('do_a');
        expect(onControlCall).toHaveBeenCalledTimes(1);
        expect(onControlCall.mock.calls[0][0].name).toBe('ctrl_continue');
    });
});
