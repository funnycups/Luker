import { describe, expect, test } from '@jest/globals';

import {
    buildFunctionCallRetryAddendum,
    buildPlainTextToolProtocolMessage,
    diagnosePlainTextFunctionCallError,
    extractAllFunctionCallsFromText,
    extractDisplayTextFromPlainTextFunctionResponse,
    isToolCallMandatory,
    mergeUserAddendumIntoPromptMessages,
    normalizeToolMessagesForPlainTextFunctionCalling,
    resolveFunctionCallMode,
    TOOL_PROTOCOL_STYLE,
} from '../public/scripts/lib/function-call-runtime.js';

describe('buildPlainTextToolProtocolMessage', () => {
    test('renders JSON_SCHEMA mode as human-readable parameter guidance', () => {
        const prompt = buildPlainTextToolProtocolMessage([
            {
                type: 'function',
                function: {
                    name: 'lookup_facts',
                    description: 'Look up facts with strict filters.',
                    parameters: {
                        type: 'object',
                        properties: {
                            query: {
                                type: 'string',
                                description: 'Search query text.',
                                minLength: 3,
                            },
                            safe_search: {
                                type: 'string',
                                enum: ['off', 'moderate', 'strict'],
                                default: 'moderate',
                            },
                            max_results: {
                                type: 'integer',
                                minimum: 1,
                                maximum: 5,
                            },
                            tags: {
                                type: 'array',
                                items: { type: 'string' },
                            },
                        },
                        required: ['query'],
                        additionalProperties: false,
                    },
                },
            },
        ], {
            style: TOOL_PROTOCOL_STYLE.JSON_SCHEMA,
            triggerSignal: '<Function_Test_Start/>',
        });

        expect(prompt).toContain('Required parameters: query');
        expect(prompt).toContain('Optional parameters: safe_search, max_results, tags');
        expect(prompt).toContain('Parameter details:');
        expect(prompt).toContain('- query:');
        expect(prompt).toContain('  - required: Yes');
        expect(prompt).toContain('  - constraints: {"minLength":3}');
        expect(prompt).toContain('  - enum: ["off","moderate","strict"]');
        expect(prompt).toContain('Schema rules: additionalProperties=false');
        expect(prompt).not.toContain('<parameters_schema>');
    });
});

describe('buildFunctionCallRetryAddendum', () => {
    test('includes explicit failure patterns and a corrected skeleton', () => {
        const addendum = buildFunctionCallRetryAddendum({
            rawResponse: 'I will call a tool now.',
            errorDetails: 'Missing <function_calls> tag after trigger signal.',
            triggerSignal: '<Function_Test_Start/>',
            requiredFunctionName: 'lookup_facts',
            plainTextMode: true,
        });

        expect(addendum).toContain('Common invalid patterns to avoid:');
        expect(addendum).toContain('Correct skeleton:');
        expect(addendum).toContain('<Function_Test_Start/>');
        expect(addendum).toContain('<function_calls>');
        expect(addendum).toContain('Required function name: lookup_facts.');
    });
});

describe('isToolCallMandatory', () => {
    test('returns false for optional tool usage', () => {
        expect(isToolCallMandatory()).toBe(false);
        expect(isToolCallMandatory({ toolChoice: 'auto' })).toBe(false);
    });

    test('returns true when tool_choice or required function enforces a call', () => {
        expect(isToolCallMandatory({ toolChoice: 'required' })).toBe(true);
        expect(isToolCallMandatory({ requiredFunctionName: 'lookup_facts' })).toBe(true);
    });
});

describe('resolveFunctionCallMode', () => {
    test('"auto" + plain-text enabled resolves to prompt_xml so extensions honor the setting', () => {
        expect(resolveFunctionCallMode({ requestedMode: 'auto', plainTextEnabled: true })).toBe('prompt_xml');
    });

    test('"auto" + plain-text disabled resolves to native', () => {
        expect(resolveFunctionCallMode({ requestedMode: 'auto', plainTextEnabled: false })).toBe('native');
    });

    test('"native" forces native even when plain-text setting is enabled', () => {
        expect(resolveFunctionCallMode({ requestedMode: 'native', plainTextEnabled: true })).toBe('native');
        expect(resolveFunctionCallMode({ requestedMode: 'native', plainTextEnabled: false })).toBe('native');
    });

    test('"prompt_xml" forces prompt_xml regardless of setting', () => {
        expect(resolveFunctionCallMode({ requestedMode: 'prompt_xml', plainTextEnabled: false })).toBe('prompt_xml');
        expect(resolveFunctionCallMode({ requestedMode: 'prompt_xml', plainTextEnabled: true })).toBe('prompt_xml');
    });

    test('unknown mode strings fall back to auto behavior', () => {
        expect(resolveFunctionCallMode({ requestedMode: 'unknown_mode', plainTextEnabled: false })).toBe('native');
        expect(resolveFunctionCallMode({ requestedMode: 'unknown_mode', plainTextEnabled: true })).toBe('prompt_xml');
    });

    test('missing/empty requestedMode behaves like "auto"', () => {
        expect(resolveFunctionCallMode({ plainTextEnabled: true })).toBe('prompt_xml');
        expect(resolveFunctionCallMode({ plainTextEnabled: false })).toBe('native');
        expect(resolveFunctionCallMode({ requestedMode: '', plainTextEnabled: true })).toBe('prompt_xml');
        expect(resolveFunctionCallMode()).toBe('native');
    });
});

describe('extractAllFunctionCallsFromText', () => {
    const TRIGGER = '<Function_Tst1_Start/>';

    function makeResponse(content) {
        return { choices: [{ message: { role: 'assistant', content } }] };
    }

    test('parses calls from a trigger-scoped <function_calls> payload', () => {
        const content = [
            'Let me check that.',
            TRIGGER,
            '<function_calls>',
            '  <function_call>',
            '    <tool>lookup_facts</tool>',
            '    <args_json><![CDATA[{"query":"alpha"}]]></args_json>',
            '  </function_call>',
            '</function_calls>',
        ].join('\n');
        const calls = extractAllFunctionCallsFromText(makeResponse(content), null, {
            triggerSignal: TRIGGER,
            triggerRequired: true,
        });
        expect(calls).toHaveLength(1);
        expect(calls[0].name).toBe('lookup_facts');
        expect(calls[0].args).toEqual({ query: 'alpha' });
    });

    test.each([
        ['CDATA keeps entities', '<![CDATA[{"text":"<p title=&quot;x&quot;>A &amp; B</p> &lt;"}]]>', { text: '<p title=&quot;x&quot;>A &amp; B</p> &lt;' }],
        ['plain text decodes entities once', '{&quot;text&quot;:&quot;1 &lt; 2 &amp;amp; 3&quot;}', { text: '1 < 2 &amp; 3' }],
        ['plain text around several CDATA sections', '{&quot;a&quot;:<![CDATA["x &amp; y"]]>,&quot;b&quot;:&quot;p &amp; q&quot;,"c":<![CDATA["&lt;"]]>}', { a: 'x &amp; y', b: 'p & q', c: '&lt;' }],
        ['entities and terminators split between CDATA sections', '<![CDATA[{"text":"a]]]]><![CDATA[>b &am]]><![CDATA[p; c"}]]>', { text: 'a]]>b &amp; c' }],
    ])('reads <args_json> as XML: %s', (_name, payload, expected) => {
        const content = `${TRIGGER}\n<function_calls><function_call><tool>edit</tool><args_json>${payload}</args_json></function_call></function_calls>`;
        expect(extractAllFunctionCallsFromText(makeResponse(content), null, {
            triggerSignal: TRIGGER,
            triggerRequired: true,
        })).toEqual([{ id: '', name: 'edit', args: expected }]);
    });

    test('reports entity-escaped JSON inside CDATA as invalid JSON', () => {
        const content = `${TRIGGER}\n<function_calls><function_call><tool>edit</tool><args_json><![CDATA[{&quot;a&quot;:1}]]></args_json></function_call></function_calls>`;
        const options = { triggerSignal: TRIGGER, triggerRequired: true };
        expect(() => extractAllFunctionCallsFromText(makeResponse(content), null, options))
            .toThrow('Tool call \'edit\' <args_json> is not valid JSON.');
        expect(diagnosePlainTextFunctionCallError(makeResponse(content), options))
            .toMatch(/^Invalid JSON in <args_json>: /);
    });

    test('a trigger-less response stays classified as no-tool even when it contains a <function_calls> payload', () => {
        // The trigger signal is the sole intent marker of the strict
        // plain-text contract; a payload without it is a protocol
        // violation the caller sees as an ordinary text reply — the
        // payload must not be executed.
        const content = [
            '<function_calls>',
            '  <function_call>',
            '    <tool>lookup_facts</tool>',
            '    <args_json><![CDATA[{"query":"alpha"}]]></args_json>',
            '  </function_call>',
            '</function_calls>',
        ].join('\n');
        expect(() => extractAllFunctionCallsFromText(makeResponse(content), null, {
            triggerSignal: TRIGGER,
            triggerRequired: true,
        })).toThrow('Model text output did not include the required trigger signal.');
    });
});

describe('extractDisplayTextFromPlainTextFunctionResponse', () => {
    const TRIGGER = '<Function_Tst1_Start/>';

    test('returns the preamble before the trigger when the trigger is present', () => {
        const payload = [
            '<function_calls>',
            '  <function_call>',
            '    <tool>lookup_facts</tool>',
            '  </function_call>',
            '</function_calls>',
        ].join('\n');
        const source = `Answer text.\n${TRIGGER}\n${payload}`;
        expect(extractDisplayTextFromPlainTextFunctionResponse(source, { triggerSignal: TRIGGER }))
            .toBe('Answer text.');
    });

    test('returns trigger-less text verbatim, keeping an unparsed <function_calls> payload visible', () => {
        // If the pipeline did not parse the payload as tool calls, it has
        // no business removing it from the visible reply: the model's
        // protocol violation must stay 1:1 in the assistant text.
        const source = [
            'About to edit the preset.',
            '<function_calls>',
            '  <function_call>',
            '    <tool>apply_edits</tool>',
            '    <args_json><![CDATA[{"edits":[]}]]></args_json>',
            '  </function_call>',
            '</function_calls>',
        ].join('\n');
        expect(extractDisplayTextFromPlainTextFunctionResponse(source, { triggerSignal: TRIGGER }))
            .toBe(source);
    });

    test('returns plain prose unchanged', () => {
        expect(extractDisplayTextFromPlainTextFunctionResponse('Just a normal reply.', { triggerSignal: TRIGGER }))
            .toBe('Just a normal reply.');
    });
});

describe('normalizeToolMessagesForPlainTextFunctionCalling', () => {
    test('preserves tool result text and image parts instead of stringifying arrays to [object Object]', () => {
        const messages = [
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
            },
            {
                role: 'tool',
                tool_call_id: 'tc1',
                content: [
                    { type: 'text', text: 'screenshot ready' },
                    { type: 'image', data: 'AAAA', mimeType: 'image/png' },
                ],
            },
        ];

        const normalized = normalizeToolMessagesForPlainTextFunctionCalling(messages);
        expect(normalized[1].role).toBe('user');
        expect(Array.isArray(normalized[1].content)).toBe(true);
        expect(normalized[1].content[0].type).toBe('text');
        expect(normalized[1].content[0].text).toContain('screenshot ready');
        expect(normalized[1].content[0].text).not.toContain('[object Object]');
        expect(normalized[1].content[1]).toEqual({
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,AAAA' },
        });
    });

    test('flattens text-only tool content arrays to a formatted string', () => {
        const normalized = normalizeToolMessagesForPlainTextFunctionCalling([
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'capture', arguments: '{}' } }],
            },
            {
                role: 'tool',
                tool_call_id: 'tc1',
                content: [{ type: 'text', text: 'ok' }],
            },
        ]);
        expect(typeof normalized[1].content).toBe('string');
        expect(normalized[1].content).toContain('<tool_result>\nok\n</tool_result>');
    });

    test('preserves multimodal content arrays when appending plain-text tool calls on assistant turns', () => {
        const normalized = normalizeToolMessagesForPlainTextFunctionCalling([
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'Inspecting frame' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
                ],
                tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'inspect', arguments: '{"x":1}' } }],
            },
        ], { triggerSignal: '<TRIG/>' });

        expect(Array.isArray(normalized[0].content)).toBe(true);
        expect(normalized[0].content).toHaveLength(3);
        expect(normalized[0].content[0]).toEqual({ type: 'text', text: 'Inspecting frame' });
        expect(normalized[0].content[1]).toEqual({
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,BBBB' },
        });
        expect(normalized[0].content[2].type).toBe('text');
        expect(normalized[0].content[2].text).toContain('<TRIG/>');
        expect(normalized[0].content[2].text).toContain('<tool>inspect</tool>');
        expect(normalized[0].tool_calls).toBeUndefined();
    });

    test('writes earlier tool calls so that their arguments parse back unchanged', () => {
        const triggerSignal = '<TRIG/>';
        const args = { old_string: '<p>A &amp; B</p>', new_string: 'if (a &lt; b) x[y[0]]>1 && "&quot;"' };
        const [message] = normalizeToolMessagesForPlainTextFunctionCalling([{
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc3', type: 'function', function: { name: 'edit', arguments: JSON.stringify(args) } }],
        }], { triggerSignal });

        expect(extractAllFunctionCallsFromText({ choices: [{ message }] }, null, { triggerSignal, triggerRequired: true }))
            .toEqual([{ id: '', name: 'edit', args }]);
    });
});

describe('mergeUserAddendumIntoPromptMessages', () => {
    test('preserves multimodal content arrays on the last user message', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Describe this image' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,CCCC' } },
                ],
            },
        ];

        const updated = mergeUserAddendumIntoPromptMessages(messages, 'Retry with tool XML', 'function_call_protocol');
        expect(Array.isArray(updated[0].content)).toBe(true);
        expect(updated[0].content).toHaveLength(3);
        expect(updated[0].content[0]).toEqual({ type: 'text', text: 'Describe this image' });
        expect(updated[0].content[1]).toEqual({
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,CCCC' },
        });
        expect(updated[0].content[2]).toEqual({
            type: 'text',
            text: '<function_call_protocol>\nRetry with tool XML\n</function_call_protocol>',
        });
    });
});
