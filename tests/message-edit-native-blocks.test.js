/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { mergeMessages } from '../src/prompt-converters.js';
import { shapeChatMessagePayload } from '../public/scripts/chat-message-shape.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();
globalThis.toastr = { info: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() };

const mockChat = [];

jest.unstable_mockModule('../public/lib.js', () => ({
    default: {},
    lodash: {},
    Fuse: class {},
    DOMPurify: { sanitize: (s) => String(s ?? '') },
    hljs: {},
    localforage: {},
    Handlebars: {},
    css: {},
    Bowser: { parse: () => ({ browser: {}, os: {}, platform: {} }) },
    DiffMatchPatch: class {},
    SVGInject: () => {},
    showdown: {},
    moment: () => ({}),
    seedrandom: () => Math.random,
    Popper: {},
    droll: {},
    morphdom: () => {},
    slideToggle: () => {},
    chalk: {},
    yaml: {},
    chevrotain: {},
    gzipSync: () => new Uint8Array(),
    gzip: () => {},
    sha256: () => '',
}));
jest.unstable_mockModule('../public/script.js', () => ({
    chat: mockChat,
    closeMessageEditor: jest.fn(),
    event_types: {
        MESSAGE_REASONING_EDITED: 'message_reasoning_edited',
        MESSAGE_REASONING_DELETED: 'message_reasoning_deleted',
    },
    eventSource: { emit: jest.fn(async () => {}), on: jest.fn(), makeFirst: jest.fn() },
    main_api: 'openai',
    messageFormatting: (s) => s,
    saveChatConditional: jest.fn(async () => {}),
    saveChatDebounced: jest.fn(),
    saveSettingsDebounced: jest.fn(),
    addCopyToCodeBlocks: jest.fn(),
    substituteParams: (s) => s,
    syncMesToSwipe: jest.fn(),
    updateMessageBlock: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/extensions/regex/engine.js', () => ({
    getRegexedString: (s) => s,
    regex_placement: { REASONING: 1 },
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    getCurrentLocale: () => 'en',
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => s,
}));
jest.unstable_mockModule('../public/scripts/macros/macro-system.js', () => ({
    MacroCategory: {},
    macros: { register: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/openai.js', () => ({
    chat_completion_sources: {
        OPENAI: 'openai',
        CLAUDE: 'claude',
        OPENROUTER: 'openrouter',
        MAKERSUITE: 'makersuite',
        VERTEXAI: 'vertexai',
        DEEPSEEK: 'deepseek',
        XAI: 'xai',
        GROQ: 'groq',
        PERPLEXITY: 'perplexity',
        AZURE_OPENAI: 'azure_openai',
        MISTRALAI: 'mistralai',
        COHERE: 'cohere',
        MINIMAX: 'minimax',
        AIMLAPI: 'aimlapi',
        POLLINATIONS: 'pollinations',
        MOONSHOT: 'moonshot',
        COMETAPI: 'cometapi',
        CHUTES: 'chutes',
        ELECTRONHUB: 'electronhub',
        NANOGPT: 'nanogpt',
        SILICONFLOW: 'siliconflow',
        ZAI: 'zai',
        WORKERS_AI: 'workers_ai',
        FIREWORKS: 'fireworks',
        CUSTOM: 'custom',
        OPENAI_RESPONSES: 'openai_responses',
    },
    getChatCompletionModel: jest.fn(),
    oai_settings: { show_thoughts: true, chat_completion_source: 'openai' },
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    Popup: { show: { confirm: jest.fn(async () => true) } },
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    performFuzzySearch: jest.fn(),
    power_user: {
        auto_save_msg_edits: true,
        reasoning: { name: 'Think XML', prefix: '<think>', suffix: '</think>', separator: '\n' },
    },
}));
jest.unstable_mockModule('../public/scripts/preset-manager.js', () => ({ getPresetManager: () => null }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({ SlashCommand: { fromProps: () => ({}) } }));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: { fromProps: () => ({}) },
    SlashCommandNamedArgument: { fromProps: () => ({}) },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: {},
    enumIcons: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/textgen-settings.js', () => ({
    textgen_types: {},
    textgenerationwebui_settings: {},
}));
jest.unstable_mockModule('../public/scripts/util/stream-fadein.js', () => ({ applyStreamFadeIn: jest.fn() }));
jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    copyText: jest.fn(),
    escapeRegex: (s) => String(s),
    isFalseBoolean: () => false,
    isTrueBoolean: (v) => v === true,
    setDatasetProperty: jest.fn(),
    stringToRange: jest.fn(),
    trimSpaces: (s) => String(s).trim(),
}));
jest.unstable_mockModule('../public/scripts/named-resource-read.js', () => ({
    isSummaryResourceEntry: (e) => Boolean(e && e._summary === true),
    readPresetDocument: jest.fn(),
}));

let reasoningMod;

beforeAll(async () => {
    reasoningMod = await import('../public/scripts/reasoning.js');
});

describe('clearNativeReplayBlocks on edited messages and mergeMessages compatibility', () => {
    test('clears native_content_blocks, native_parts, and responses_output_items from message and active swipe only, allowing mergeMessages to merge consecutive turns', () => {
        const message = {
            mes: 'Edited reply text',
            swipe_id: 1,
            swipes: ['Swipe 0', 'Edited reply text'],
            extra: {
                api: 'openai',
                bias: null,
                native_content_blocks: [{ type: 'text', text: 'Original reply text' }],
                native_parts: [{ text: 'Original reply text', thoughtSignature: 'sig-1' }],
                responses_output_items: [{ type: 'message', content: [{ type: 'output_text', text: 'Original reply text' }] }],
            },
            swipe_info: [
                {
                    extra: {
                        api: 'openai',
                        native_content_blocks: [{ type: 'text', text: 'Swipe 0 native' }],
                        native_parts: [{ text: 'Swipe 0 native' }],
                        responses_output_items: [{ type: 'message', id: 's0' }],
                    },
                },
                {
                    extra: {
                        api: 'openai',
                        native_content_blocks: [{ type: 'text', text: 'Original reply text' }],
                        native_parts: [{ text: 'Original reply text', thoughtSignature: 'sig-1' }],
                        responses_output_items: [{ type: 'message', id: 's1' }],
                    },
                },
            ],
        };

        // Before clearing, mergeMessages refuses to merge consecutive assistant turns carrying native replay envelopes.
        const beforeMerge = mergeMessages([
            shapeChatMessagePayload({ role: 'assistant', content: message.mes, ...message.extra }, 'claude'),
            shapeChatMessagePayload({ role: 'assistant', content: 'Follow-up assistant turn' }, 'claude'),
        ], { userName: 'User', charName: 'Char' });
        expect(beforeMerge).toHaveLength(2);

        reasoningMod.clearNativeReplayBlocks(message);

        // Message extra cleared while preserving unrelated metadata.
        expect(message.extra.api).toBe('openai');
        expect(message.extra.native_content_blocks).toBeUndefined();
        expect(message.extra.native_parts).toBeUndefined();
        expect(message.extra.responses_output_items).toBeUndefined();

        // Active swipe (index 1) cleared.
        expect(message.swipe_info[1].extra.api).toBe('openai');
        expect(message.swipe_info[1].extra.native_content_blocks).toBeUndefined();
        expect(message.swipe_info[1].extra.native_parts).toBeUndefined();
        expect(message.swipe_info[1].extra.responses_output_items).toBeUndefined();

        // Inactive swipe (index 0) untouched.
        expect(message.swipe_info[0].extra.native_content_blocks).toEqual([{ type: 'text', text: 'Swipe 0 native' }]);
        expect(message.swipe_info[0].extra.native_parts).toEqual([{ text: 'Swipe 0 native' }]);
        expect(message.swipe_info[0].extra.responses_output_items).toEqual([{ type: 'message', id: 's0' }]);

        // After clearing, mergeMessages merges consecutive same-role messages cleanly.
        const afterMergeClaude = mergeMessages([
            shapeChatMessagePayload({ role: 'assistant', content: message.mes, ...message.extra }, 'claude'),
            shapeChatMessagePayload({ role: 'assistant', content: 'Follow-up assistant turn' }, 'claude'),
        ], { userName: 'User', charName: 'Char' });
        expect(afterMergeClaude).toHaveLength(1);
        expect(afterMergeClaude[0].content).toBe('Edited reply text\n\nFollow-up assistant turn');

        const afterMergeNonClaude = mergeMessages([
            shapeChatMessagePayload({ role: 'assistant', content: message.mes, ...message.extra }, 'makersuite'),
            shapeChatMessagePayload({ role: 'assistant', content: 'Follow-up assistant turn' }, 'makersuite'),
        ], { userName: 'User', charName: 'Char' });
        expect(afterMergeNonClaude).toHaveLength(1);
        expect(afterMergeNonClaude[0].content).toBe('Edited reply text\n\nFollow-up assistant turn');
    });

    test('reasoning edit and delete handlers clear stale native replay blocks on message and active swipe', async () => {
        reasoningMod.initReasoning();

        const msg = {
            mes: 'Reply',
            swipe_id: 0,
            swipes: ['Reply'],
            extra: {
                reasoning: 'Old thought',
                native_content_blocks: [{ type: 'thinking', thinking: 'Old thought', signature: 'sig' }],
                native_parts: [{ text: 'Old thought', thought: true }],
                responses_output_items: [{ type: 'reasoning', id: 'r1' }],
            },
            swipe_info: [{
                extra: {
                    reasoning: 'Old thought',
                    native_content_blocks: [{ type: 'thinking', thinking: 'Old thought', signature: 'sig' }],
                    native_parts: [{ text: 'Old thought', thought: true }],
                    responses_output_items: [{ type: 'reasoning', id: 'r1' }],
                },
            }],
        };
        mockChat.splice(0, mockChat.length, msg);

        document.body.innerHTML = `
            <div class="mes" mesid="0">
                <div class="mes_block">
                    <details class="mes_reasoning_details" open>
                        <div class="mes_reasoning_actions">
                            <button class="mes_reasoning_edit_done"></button>
                            <button class="mes_reasoning_delete"></button>
                        </div>
                        <textarea class="reasoning_edit_textarea">New edited thought</textarea>
                    </details>
                </div>
            </div>
        `;

        globalThis.$('.mes_reasoning_edit_done').trigger('click');
        await Promise.resolve();
        await Promise.resolve();

        expect(msg.extra.reasoning).toBe('New edited thought');
        expect(msg.extra.native_content_blocks).toBeUndefined();
        expect(msg.extra.native_parts).toBeUndefined();
        expect(msg.extra.responses_output_items).toBeUndefined();
        expect(msg.swipe_info[0].extra.native_content_blocks).toBeUndefined();
        expect(msg.swipe_info[0].extra.native_parts).toBeUndefined();
        expect(msg.swipe_info[0].extra.responses_output_items).toBeUndefined();

        // Re-seed native blocks and verify delete reasoning clears them too.
        msg.extra.native_content_blocks = [{ type: 'thinking', thinking: 'New' }];
        msg.swipe_info[0].extra.native_parts = [{ text: 'New', thought: true }];
        globalThis.$('.mes_reasoning_delete').trigger('click');
        await Promise.resolve();
        await Promise.resolve();

        expect(msg.extra.reasoning).toBe('');
        expect(msg.extra.native_content_blocks).toBeUndefined();
        expect(msg.swipe_info[0].extra.native_parts).toBeUndefined();
    });

    test('extractReasoningFromData extracts non-streaming reasoning for groq, perplexity, openai, azure_openai, and reasoning_details', () => {
        for (const source of ['groq', 'perplexity', 'openai', 'azure_openai']) {
            expect(reasoningMod.extractReasoningFromData({
                choices: [{ message: { content: 'Answer', reasoning_content: `cot-${source}` } }],
            }, { mainApi: 'openai', chatCompletionSource: source })).toBe(`cot-${source}`);

            expect(reasoningMod.extractReasoningFromData({
                choices: [{ message: { content: 'Answer', reasoning: `plain-${source}` } }],
            }, { mainApi: 'openai', chatCompletionSource: source })).toBe(`plain-${source}`);

            expect(reasoningMod.extractReasoningFromData({
                choices: [{
                    message: {
                        content: 'Answer',
                        reasoning_details: [
                            { type: 'reasoning.summary', summary: `sum-${source}` },
                            { type: 'reasoning.encrypted', data: 'opaque' },
                        ],
                    },
                }],
            }, { mainApi: 'openai', chatCompletionSource: source })).toBe(`sum-${source}`);
        }
    });
});
