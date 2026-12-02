import { describe, test, expect } from '@jest/globals';
import { normalizePromptMessageRole, normalizePromptMessages } from '../../public/scripts/lib/prompt-messages.js';

describe('normalizePromptMessageRole', () => {
    test('normalizes known roles and falls back to system for unknown values', () => {
        expect(normalizePromptMessageRole(' User ')).toBe('user');
        expect(normalizePromptMessageRole('ASSISTANT')).toBe('assistant');
        expect(normalizePromptMessageRole('tool')).toBe('tool');
        expect(normalizePromptMessageRole('developer')).toBe('system');
        expect(normalizePromptMessageRole(undefined)).toBe('system');
    });
});

describe('normalizePromptMessages', () => {
    test('forwards non-empty native_parts, native_content_blocks, and responses_output_items as deep-cloned arrays and omits empty arrays', () => {
        const nativeParts = [{ text: 'hello', thought: true }];
        const nativeContentBlocks = [{ type: 'thinking', thinking: 'plan', signature: 'sig-a' }];
        const responsesOutputItems = [{ type: 'reasoning', id: 'rs_1', summary: [{ text: 's' }] }];

        const input = [
            {
                role: 'assistant',
                content: 'reply',
                native_parts: nativeParts,
                native_content_blocks: nativeContentBlocks,
                responses_output_items: responsesOutputItems,
            },
            {
                role: 'assistant',
                content: 'empty-arrays',
                native_parts: [],
                native_content_blocks: [],
                responses_output_items: [],
            },
        ];

        const out = normalizePromptMessages(input);
        expect(out).toHaveLength(2);

        expect(out[0].native_parts).toEqual(nativeParts);
        expect(out[0].native_parts).not.toBe(nativeParts);
        expect(out[0].native_content_blocks).toEqual(nativeContentBlocks);
        expect(out[0].native_content_blocks).not.toBe(nativeContentBlocks);
        expect(out[0].responses_output_items).toEqual(responsesOutputItems);
        expect(out[0].responses_output_items).not.toBe(responsesOutputItems);

        nativeParts[0].text = 'mutated';
        nativeContentBlocks[0].thinking = 'mutated';
        responsesOutputItems[0].summary[0].text = 'mutated';

        expect(out[0].native_parts[0].text).toBe('hello');
        expect(out[0].native_content_blocks[0].thinking).toBe('plan');
        expect(out[0].responses_output_items[0].summary[0].text).toBe('s');

        expect(Object.hasOwn(out[1], 'native_parts')).toBe(false);
        expect(Object.hasOwn(out[1], 'native_content_blocks')).toBe(false);
        expect(Object.hasOwn(out[1], 'responses_output_items')).toBe(false);
    });

    test('preserves applyPluginRegex only when strictly boolean false', () => {
        const out = normalizePromptMessages([
            { role: 'assistant', content: 'opt-out', applyPluginRegex: false },
            { role: 'assistant', content: 'true-flag', applyPluginRegex: true },
            { role: 'assistant', content: 'undef-flag', applyPluginRegex: undefined },
            { role: 'assistant', content: 'string-false', applyPluginRegex: 'false' },
            { role: 'assistant', content: 'zero-flag', applyPluginRegex: 0 },
            { role: 'assistant', content: 'null-flag', applyPluginRegex: null },
        ]);

        expect(out).toHaveLength(6);
        expect(out[0].applyPluginRegex).toBe(false);
        for (let i = 1; i < out.length; i += 1) {
            expect(Object.hasOwn(out[i], 'applyPluginRegex')).toBe(false);
        }
    });

    test('keeps existing replay/provenance fields intact and strips unknown internal flags like substituteMacros', () => {
        const toolCalls = [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }];
        const reasoningBlocks = [{ type: 'thinking', thinking: 'hmm' }];
        const reasoningDetails = [{ type: 'reasoning.text', text: 'detail' }];

        const out = normalizePromptMessages([
            {
                role: 'assistant',
                content: 'answer',
                name: 'helper',
                tool_calls: toolCalls,
                signature: 'sig-1',
                reasoning: 'raw reasoning',
                reasoning_blocks: reasoningBlocks,
                reasoning_details: reasoningDetails,
                sourceFloorIndex: 4,
                substituteMacros: false,
                customUnknownFlag: true,
            },
            {
                role: 'tool',
                content: '{"ok":true}',
                tool_call_id: 'call_1',
                substituteMacros: false,
            },
        ]);

        expect(out).toHaveLength(2);
        expect(out[0]).toEqual({
            role: 'assistant',
            content: 'answer',
            name: 'helper',
            tool_calls: toolCalls,
            signature: 'sig-1',
            reasoning: 'raw reasoning',
            reasoning_blocks: reasoningBlocks,
            reasoning_details: reasoningDetails,
            sourceFloorIndex: 4,
        });
        expect(Object.hasOwn(out[0], 'substituteMacros')).toBe(false);
        expect(Object.hasOwn(out[0], 'customUnknownFlag')).toBe(false);

        expect(out[1]).toEqual({
            role: 'tool',
            content: '{"ok":true}',
            tool_call_id: 'call_1',
        });
        expect(Object.hasOwn(out[1], 'substituteMacros')).toBe(false);
    });

    test('preserves assistant tool_calls messages with empty string content and their native replay fields while dropping plain empty messages', () => {
        const out = normalizePromptMessages([
            { role: 'user', content: '' },
            { role: 'assistant', content: '   ' },
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'edit', arguments: '{}' } }],
                native_parts: [{ functionCall: { name: 'edit', args: {} }, thoughtSignature: 'ts_1' }],
                native_content_blocks: [{ type: 'tool_use', id: 'call_2', name: 'edit', input: {} }],
                responses_output_items: [{ type: 'function_call', call_id: 'call_2', name: 'edit', arguments: '{}' }],
                applyPluginRegex: false,
            },
        ]);

        expect(out).toHaveLength(1);
        expect(out[0]).toEqual({
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'edit', arguments: '{}' } }],
            native_parts: [{ functionCall: { name: 'edit', args: {} }, thoughtSignature: 'ts_1' }],
            native_content_blocks: [{ type: 'tool_use', id: 'call_2', name: 'edit', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'call_2', name: 'edit', arguments: '{}' }],
            applyPluginRegex: false,
        });
    });
});
