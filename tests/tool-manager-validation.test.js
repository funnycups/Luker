// SPDX-License-Identifier: AGPL-3.0-or-later

import { beforeAll, afterEach, describe, expect, jest, test } from '@jest/globals';

const mockChat = [];
const mockSaveChatConditional = jest.fn(async () => {});

jest.unstable_mockModule('../public/script.js', () => ({
    addOneMessage: jest.fn(),
    chat: mockChat,
    event_types: { TOOL_CALLS_PERFORMED: 'tool_calls_performed', TOOL_CALLS_RENDERED: 'tool_calls_rendered' },
    eventSource: { on: jest.fn(), emit: jest.fn(async () => {}) },
    getGeneratingApi: () => 'openai',
    getGeneratingModel: () => 'gpt-4o',
    main_api: 'openai',
    saveChatConditional: mockSaveChatConditional,
    system_avatar: 'img/five.png',
    systemUserName: 'System',
}));
jest.unstable_mockModule('../public/scripts/openai.js', () => ({
    chat_completion_sources: {
        OPENAI: 'openai',
        AZURE_OPENAI: 'azure_openai',
        OPENAI_RESPONSES: 'openai_responses',
        CUSTOM: 'custom',
        MAKERSUITE: 'makersuite',
        VERTEXAI: 'vertexai',
    },
    custom_prompt_post_processing_types: {
        NONE: '',
        MERGE: 'merge',
        SEMI: 'semi',
        STRICT: 'strict',
        SINGLE: 'single',
    },
    getChatCompletionModel: () => 'gpt-4o',
    model_list: [],
    oai_settings: {},
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    Popup: class Popup {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: { fromProps: jest.fn() },
    SlashCommandNamedArgument: { fromProps: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandClosure.js', () => ({
    SlashCommandClosure: class SlashCommandClosure {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    enumIcons: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    enumTypes: {},
    SlashCommandEnumValue: class SlashCommandEnumValue {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandReturnHelper.js', () => ({
    slashCommandReturnHelper: {},
}));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    isTrueBoolean: () => false,
}));

let ToolManager;

beforeAll(async () => {
    ({ ToolManager } = await import('../public/scripts/tool-calling.js'));
});

afterEach(() => {
    ToolManager.unregisterFunctionTool('test_bool_tool');
    ToolManager.unregisterFunctionTool('test_schemaless_tool');
});

describe('ToolManager.invokeFunctionTool schema validation', () => {
    test('returns an Error without calling action when optional boolean is null', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const action = jest.fn(async (args) => ({ ok: true, args }));
        ToolManager.registerFunctionTool({
            name: 'test_bool_tool',
            displayName: 'Test Bool Tool',
            description: 'Checks boolean flag.',
            parameters: {
                type: 'object',
                properties: {
                    flag: { type: 'boolean' },
                },
                required: [],
                additionalProperties: false,
            },
            action,
        });

        try {
            const bad = await ToolManager.invokeFunctionTool('test_bool_tool', JSON.stringify({ flag: null }));
            expect(bad).toBeInstanceOf(Error);
            expect(bad.message).toContain('expected type \'boolean\', got \'null\'');
            expect(action).not.toHaveBeenCalled();

            const good = await ToolManager.invokeFunctionTool('test_bool_tool', JSON.stringify({ flag: true }));
            expect(action).toHaveBeenCalledTimes(1);
            expect(JSON.parse(good)).toEqual({ ok: true, args: { flag: true } });
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('invokes tool normally when registered with an empty schema object', async () => {
        const action = jest.fn(async () => 'done');
        ToolManager.registerFunctionTool({
            name: 'test_schemaless_tool',
            displayName: 'Test Schemaless',
            description: 'No schema constraints.',
            parameters: {},
            action,
        });

        const res = await ToolManager.invokeFunctionTool('test_schemaless_tool', '{}');
        expect(res).toBe('done');
        expect(action).toHaveBeenCalledTimes(1);
    });
});

describe('ToolManager.saveFunctionToolInvocations replay persistence', () => {
    const originalDocument = globalThis.document;

    afterEach(() => {
        mockChat.length = 0;
        mockSaveChatConditional.mockClear();
        globalThis.document = originalDocument;
    });

    test('persists standalone_tool_turn and all 6 native replay fields alongside lukerGenerationId', async () => {
        const makeEl = (tag) => ({
            tag,
            classList: { add: () => {} },
            children: [],
            textContent: '',
            append(...nodes) { this.children.push(...nodes); },
            get outerHTML() { return `<${tag}>${this.textContent}</${tag}>`; },
        });
        globalThis.document = { createElement: makeEl };

        const replayExtra = {
            reasoning: 'internal plan',
            reasoning_type: 'model',
            reasoning_signature: 'sig-1',
            reasoning_blocks: [{ type: 'thinking', thinking: 'internal plan', signature: 'sig-b' }],
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd-1', data: 'enc' }],
            native_parts: [{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'g-sig' }],
            native_content_blocks: [{ type: 'tool_use', id: 'tc1', name: 'lookup', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'tc1', name: 'lookup', arguments: '{}' }],
        };

        await ToolManager.saveFunctionToolInvocations(
            [{ id: 'tc1', name: 'lookup', displayName: 'Lookup', parameters: '{}', result: 'ok' }],
            {
                lukerGenerationId: 'gen-42',
                lukerGenerationIds: ['gen-41', 'gen-42'],
                standaloneToolTurn: true,
                originName: 'Alice',
                replayExtra,
            },
        );

        expect(mockChat).toHaveLength(1);
        expect(mockChat[0].extra).toMatchObject({
            isSmallSys: true,
            standalone_tool_turn: true,
            tool_origin_name: 'Alice',
            ...replayExtra,
        });
        expect(mockSaveChatConditional).toHaveBeenCalledWith({
            lukerGenerationId: 'gen-42',
            lukerGenerationIds: ['gen-41', 'gen-42'],
        });
    });

    test('preserves native replay envelopes on the active swipe tool call entry', async () => {
        const replayExtra = {
            reasoning: 'plan the lookup',
            reasoning_type: 'model',
            reasoning_signature: 'swipe-sig-1',
            reasoning_blocks: [{ type: 'thinking', thinking: 'plan the lookup', signature: 'swipe-block-sig' }],
            reasoning_details: [{ type: 'reasoning.encrypted', id: 'swipe-rd-1', data: 'enc' }],
            native_parts: [{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'swipe-gsig' }],
            native_content_blocks: [{ type: 'tool_use', id: 'tc1', name: 'lookup', input: {} }],
            responses_output_items: [{ type: 'function_call', call_id: 'tc1', name: 'lookup', arguments: '{}' }],
        };
        const swipeMessage = {
            name: 'Alice',
            is_user: false,
            mes: 'Checking first.',
            extra: { ...replayExtra },
        };
        const invocations = [{ id: 'tc1', name: 'lookup', displayName: 'Lookup', parameters: '{}', result: 'ok' }];

        await ToolManager.saveFunctionToolInvocations(invocations, swipeMessage);

        expect(swipeMessage.extra.swipe_tool_calls).toHaveLength(1);
        expect(swipeMessage.extra.swipe_tool_calls[0]).toMatchObject({
            text: 'Checking first.',
            tool_invocations: invocations,
            api: 'openai',
            model: 'gpt-4o',
            ...replayExtra,
        });
    });
});

describe('ToolManager.isToolCallingSupported declarative capability gating', () => {
    function makeToolSettings(overrides = {}) {
        return {
            chat_completion_source: 'openai',
            function_calling: true,
            function_calling_plain_text: false,
            custom_prompt_post_processing: '',
            reverse_proxy: '',
            base_url: '',
            reasoning_effort: 'auto',
            reasoning_effort_by_source: {},
            ...overrides,
        };
    }

    test('blocks native Chat Completions tools on official gpt-6-sol and gpt-6-luna unless reasoning effort resolves to none', () => {
        for (const source of ['openai', 'azure_openai']) {
            for (const model of ['gpt-6-sol', 'gpt-6-luna']) {
                // Default ('auto') and active reasoning tiers forbid native Chat Completions tools.
                for (const effort of ['auto', 'low', 'medium', 'high', 'xhigh', 'minimal', 'min']) {
                    expect(ToolManager.isToolCallingSupported(makeToolSettings({
                        chat_completion_source: source,
                        reasoning_effort: effort,
                        reasoning_effort_by_source: { [source]: effort },
                    }), model)).toBe(false);
                }

                // Explicit Off ('off' / 'none') resolves to wire 'none' and permits native tools.
                for (const offEffort of ['off', 'none']) {
                    expect(ToolManager.isToolCallingSupported(makeToolSettings({
                        chat_completion_source: source,
                        reasoning_effort: offEffort,
                        reasoning_effort_by_source: { [source]: offEffort },
                    }), model)).toBe(true);
                }

                // Falls back cleanly to settings.reasoning_effort when reasoning_effort_by_source has no entry.
                expect(ToolManager.isToolCallingSupported(makeToolSettings({
                    chat_completion_source: source,
                    reasoning_effort: 'off',
                    reasoning_effort_by_source: {},
                }), model)).toBe(true);
            }
        }
    });

    test('permits gpt-6-sol and gpt-6-luna tools when plain-text function calling or custom base_url is active', () => {
        expect(ToolManager.isToolCallingSupported(makeToolSettings({
            chat_completion_source: 'openai',
            function_calling_plain_text: true,
            reasoning_effort_by_source: { openai: 'high' },
        }), 'gpt-6-sol')).toBe(true);

        expect(ToolManager.isToolCallingSupported(makeToolSettings({
            chat_completion_source: 'openai',
            base_url: 'https://proxy.example/v1',
            reasoning_effort_by_source: { openai: 'high' },
        }), 'gpt-6-luna')).toBe(true);

        // Responses-only models remain unsupported for native Chat Completions tools even when reasoning is off.
        expect(ToolManager.isToolCallingSupported(makeToolSettings({
            chat_completion_source: 'openai',
            reasoning_effort_by_source: { openai: 'off' },
        }), 'gpt-6-astra')).toBe(false);
    });
});
