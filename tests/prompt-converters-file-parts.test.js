// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, jest } from '@jest/globals';
import {
    PROMPT_PROCESSING_TYPE,
    convertClaudeMessages,
    convertGooglePrompt,
    embedOpenRouterMedia,
    postProcessPrompt,
    serializeOutboundMessagesForSource,
} from '../src/prompt-converters.js';
import { buildResponsesRequestBody } from '../src/luker-dispatch/providers/chat-completions/openai-responses.js';
import { dispatchDeepSeek } from '../src/luker-dispatch/providers/chat-completions/deepseek.js';
import { hoistToolMediaToUserMessages } from '../src/luker-dispatch/providers/chat-completions/tool-media.js';
import { findEntry, startInspection } from '../src/request-inspector.js';
import { CHAT_COMPLETION_SOURCES } from '../src/constants.js';

const PDF_B64 = Buffer.from('%PDF-1.7 sample').toString('base64');
const PPTX_B64 = Buffer.from('PK\x03\x04pptx-sample').toString('base64');
const PDF_DATA_URL = `data:application/pdf;base64,${PDF_B64}`;
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const PPTX_DATA_URL = `data:${PPTX_MIME};base64,${PPTX_B64}`;

function makeNames(charName = 'Assistant', userName = 'User', groupNames = []) {
    return {
        charName,
        userName,
        groupNames,
        startsWithGroupName(message) {
            return this.groupNames.some(name => message.startsWith(`${name}: `));
        },
    };
}

describe('Claude native file conversion (convertClaudeMessages)', () => {
    test('converts canonical PDF and PPTX file parts to Anthropic document blocks', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Summarize these files.' },
                    { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
                    { type: 'file', file: { filename: 'slides.pptx', file_data: PPTX_DATA_URL } },
                ],
            },
        ];

        const result = convertClaudeMessages(messages, '', true, false, makeNames());
        expect(result.messages).toEqual([
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Summarize these files.' },
                    {
                        type: 'document',
                        source: {
                            type: 'base64',
                            media_type: 'application/pdf',
                            data: PDF_B64,
                        },
                        title: 'report.pdf',
                    },
                    {
                        type: 'document',
                        source: {
                            type: 'base64',
                            media_type: PPTX_MIME,
                            data: PPTX_B64,
                        },
                        title: 'slides.pptx',
                    },
                ],
            },
        ]);
    });

    test('omits title when filename is empty and converts file parts inside tool results', () => {
        const messages = [
            { role: 'user', content: 'Fetch the report PDF.' },
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_doc', arguments: '{}' } }],
            },
            {
                role: 'tool',
                tool_call_id: 'call_1',
                content: [
                    { type: 'text', text: 'Loaded attachment.' },
                    { type: 'file', file: { file_data: PDF_DATA_URL } },
                ],
            },
        ];

        const result = convertClaudeMessages(messages, '', true, true, makeNames());
        const toolResultMsg = result.messages.find(
            m => m.role === 'user' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_result'),
        );
        expect(toolResultMsg).toBeDefined();
        const toolResultBlock = toolResultMsg.content.find(b => b.type === 'tool_result');
        expect(toolResultBlock.content).toEqual([
            { type: 'text', text: 'Loaded attachment.' },
            {
                type: 'document',
                source: {
                    type: 'base64',
                    media_type: 'application/pdf',
                    data: PDF_B64,
                },
            },
        ]);
    });

    test('preserves document blocks across consecutive user message merges and system media guard', () => {
        const messages = [
            { role: 'system', content: 'System instructions.' },
            {
                role: 'system',
                content: [
                    { type: 'text', text: 'Reference packet:' },
                    { type: 'file', file: { filename: 'guide.pdf', file_data: PDF_DATA_URL } },
                ],
            },
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'What is in section 2?' },
                    { type: 'file', file: { filename: 'deck.pptx', file_data: PPTX_DATA_URL } },
                ],
            },
        ];

        const result = convertClaudeMessages(messages, '', true, false, makeNames());
        expect(result.systemPrompt).toEqual([{ type: 'text', text: 'System instructions.' }]);
        expect(result.messages).toHaveLength(1);
        expect(result.messages[0].role).toBe('user');
        expect(result.messages[0].content.filter(b => b.type === 'document')).toEqual([
            {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: PDF_B64 },
                title: 'guide.pdf',
            },
            {
                type: 'document',
                source: { type: 'base64', media_type: PPTX_MIME, data: PPTX_B64 },
                title: 'deck.pptx',
            },
        ]);
    });

    test('moves document blocks out of assistant messages into the following user message', () => {
        const messages = [
            { role: 'user', content: 'Hello' },
            {
                role: 'assistant',
                content: [
                    { type: 'text', text: 'Here is a doc' },
                    { type: 'file', file: { filename: 'out.pdf', file_data: PDF_DATA_URL } },
                ],
            },
        ];

        const result = convertClaudeMessages(messages, '', true, false, makeNames());
        const assistantMsg = result.messages.find(m => m.role === 'assistant');
        expect(assistantMsg.content.some(b => b.type === 'document')).toBe(false);
        const lastMsg = result.messages[result.messages.length - 1];
        expect(lastMsg.role).toBe('user');
        expect(lastMsg.content).toEqual([
            {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: PDF_B64 },
                title: 'out.pdf',
            },
        ]);
    });

    test('skips malformed or missing file_data without leaking raw file parts', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Check this' },
                    { type: 'file', file: { filename: 'empty.pdf', file_data: '' } },
                    { type: 'file', file: { filename: 'broken.pdf', file_data: 'data:application/pdf;base64,' } },
                    { type: 'file', file: null },
                ],
            },
        ];

        const result = convertClaudeMessages(messages, '', true, false, makeNames());
        expect(result.messages).toEqual([
            {
                role: 'user',
                content: [{ type: 'text', text: 'Check this' }],
            },
        ]);
    });
});

describe('Gemini native file conversion (convertGooglePrompt)', () => {
    test('converts canonical PDF and PPTX file parts to inlineData parts', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Inspect both files.' },
                    { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
                    { type: 'file', file: { filename: 'slides.pptx', file_data: PPTX_DATA_URL } },
                ],
            },
        ];

        const result = convertGooglePrompt(messages, 'gemini-2.5-pro', true, makeNames());
        expect(result.contents).toEqual([
            {
                role: 'user',
                parts: [
                    { text: 'Inspect both files.' },
                    { inlineData: { mimeType: 'application/pdf', data: PDF_B64 } },
                    { inlineData: { mimeType: PPTX_MIME, data: PPTX_B64 } },
                ],
            },
        ]);
    });

    test('uses application/pdf default mime when data URL omits mime type and skips malformed data URLs', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Parse' },
                    { type: 'file', file: { filename: 'no-mime.pdf', file_data: `data:;base64,${PDF_B64}` } },
                    { type: 'file', file: { filename: 'empty.pdf', file_data: 'data:application/pdf;base64,' } },
                    { type: 'file', file: { filename: 'missing.pdf', file_data: '' } },
                ],
            },
        ];

        const result = convertGooglePrompt(messages, 'gemini-2.5-pro', true, makeNames());
        expect(result.contents).toEqual([
            {
                role: 'user',
                parts: [
                    { text: 'Parse' },
                    { inlineData: { mimeType: 'application/pdf', data: PDF_B64 } },
                ],
            },
        ]);
    });

    test('keeps system message containing file part out of system_instruction and converts tool result files', () => {
        const messages = [
            { role: 'system', content: 'Base system prompt.' },
            {
                role: 'system',
                content: [
                    { type: 'text', text: 'Reference PDF' },
                    { type: 'file', file: { filename: 'ref.pdf', file_data: PDF_DATA_URL } },
                ],
            },
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'fetch_doc', arguments: '{}' } }],
            },
            {
                role: 'tool',
                tool_call_id: 'call_1',
                content: [
                    { type: 'text', text: 'Fetched' },
                    { type: 'file', file: { filename: 'slides.pptx', file_data: PPTX_DATA_URL } },
                ],
            },
        ];

        const result = convertGooglePrompt(messages, 'gemini-2.5-pro', true, makeNames());
        expect(result.system_instruction).toEqual({ parts: [{ text: 'Base system prompt.' }] });
        expect(result.contents[0]).toEqual({
            role: 'user',
            parts: [
                { text: 'Reference PDF' },
                { inlineData: { mimeType: 'application/pdf', data: PDF_B64 } },
            ],
        });
        const toolTurn = result.contents.find(c => c.parts.some(p => p.functionResponse));
        expect(toolTurn.parts[0].functionResponse.parts).toEqual([
            { inlineData: { mimeType: PPTX_MIME, data: PPTX_B64 } },
        ]);
    });
});

describe('OpenAI Responses native file conversion (buildResponsesRequestBody)', () => {
    test('maps user and developer file parts to input_file and skips file parts on assistant messages', () => {
        const requestBody = buildResponsesRequestBody({
            model: 'gpt-5.4',
            messages: [
                { role: 'system', content: 'Be helpful.' },
                {
                    role: 'system',
                    content: [
                        { type: 'text', text: 'Attached reference:' },
                        { type: 'file', file: { filename: 'policy.pdf', file_data: PDF_DATA_URL } },
                    ],
                },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Review these.' },
                        { type: 'file', file: { filename: 'slides.pptx', file_data: PPTX_DATA_URL } },
                        { type: 'file', file: { file_data: PDF_DATA_URL } },
                        { type: 'file', file: { filename: 'empty.pdf', file_data: '' } },
                    ],
                },
                {
                    role: 'assistant',
                    content: [
                        { type: 'text', text: 'Done.' },
                        { type: 'file', file: { filename: 'ignored.pdf', file_data: PDF_DATA_URL } },
                    ],
                },
            ],
        });

        expect(requestBody.instructions).toBe('Be helpful.');
        expect(requestBody.input).toEqual([
            {
                role: 'developer',
                content: [
                    { type: 'input_text', text: 'Attached reference:' },
                    { type: 'input_file', filename: 'policy.pdf', file_data: PDF_DATA_URL },
                ],
            },
            {
                role: 'user',
                content: [
                    { type: 'input_text', text: 'Review these.' },
                    { type: 'input_file', filename: 'slides.pptx', file_data: PPTX_DATA_URL },
                    { type: 'input_file', file_data: PDF_DATA_URL },
                ],
            },
            {
                role: 'assistant',
                content: [
                    { type: 'output_text', text: 'Done.' },
                ],
            },
        ]);
    });
});

describe('OpenAI Chat / OpenRouter / Custom / DeepSeek passthrough and post-processing', () => {
    test('postProcessPrompt preserves file parts across MERGE, SEMI, STRICT, and SINGLE modes', () => {
        for (const mode of [
            PROMPT_PROCESSING_TYPE.MERGE,
            PROMPT_PROCESSING_TYPE.SEMI,
            PROMPT_PROCESSING_TYPE.STRICT,
            PROMPT_PROCESSING_TYPE.SINGLE,
        ]) {
            const messages = [
                { role: 'system', content: 'System' },
                { role: 'user', content: 'First' },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Second with file' },
                        { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
                    ],
                },
            ];
            const processed = postProcessPrompt(messages, mode, makeNames());
            const fileParts = processed.flatMap(
                m => (Array.isArray(m.content) ? m.content.filter(p => p?.type === 'file') : []),
            );
            expect(fileParts).toEqual([
                { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
            ]);
        }
    });

    test('embedOpenRouterMedia and serializeOutboundMessagesForSource preserve canonical file parts', () => {
        const messages = [
            {
                role: 'user',
                content: [
                    { type: 'text', text: 'Check attachment' },
                    { type: 'file', file: { filename: 'slides.pptx', file_data: PPTX_DATA_URL } },
                ],
            },
        ];

        embedOpenRouterMedia(messages, { audio: true, video: true });
        for (const source of ['openai', 'openrouter', 'custom', 'azure_openai']) {
            const out = serializeOutboundMessagesForSource(messages, source);
            expect(out[0].content).toEqual([
                { type: 'text', text: 'Check attachment' },
                { type: 'file', file: { filename: 'slides.pptx', file_data: PPTX_DATA_URL } },
            ]);
        }
    });

    test('hoistToolMediaToUserMessages hoists tool file parts to the following user turn', () => {
        const messages = [
            {
                role: 'tool',
                tool_call_id: 'call_1',
                content: [
                    { type: 'text', text: 'File ready' },
                    { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
                ],
            },
        ];
        const hoisted = hoistToolMediaToUserMessages(messages);
        expect(hoisted).toEqual([
            { role: 'tool', tool_call_id: 'call_1', content: 'File ready' },
            {
                role: 'user',
                content: [{ type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } }],
            },
        ]);
    });

    test('dispatchDeepSeek preserves canonical file parts in user messages', async () => {
        let capturedBody = null;
        const onFetch = jest.fn(async (_url, init) => {
            capturedBody = JSON.parse(String(init.body));
            return new Response(JSON.stringify({
                id: 'ds-1',
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
        });

        const ctx = {
            body: {
                chat_completion_source: CHAT_COMPLETION_SOURCES.DEEPSEEK,
                model: 'deepseek-chat',
                stream: false,
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: 'Read file' },
                            { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
                        ],
                    },
                ],
            },
            user: { handle: 'alice', directories: {}, profile: { handle: 'alice' } },
            signal: new AbortController().signal,
            fetch: onFetch,
            secrets: { read: jest.fn(() => 'ds-key') },
            inspection: { start: jest.fn(), attach: jest.fn(), fail: jest.fn() },
            emit: { head: jest.fn(), chunk: jest.fn(), end: jest.fn(), error: jest.fn() },
        };

        await dispatchDeepSeek(ctx);
        expect(onFetch).toHaveBeenCalledTimes(1);
        const fileParts = capturedBody.messages.flatMap(
            m => (Array.isArray(m.content) ? m.content.filter(p => p?.type === 'file') : []),
        );
        expect(fileParts).toEqual([
            { type: 'file', file: { filename: 'report.pdf', file_data: PDF_DATA_URL } },
        ]);
    });
});

describe('Request Inspector accounting for native file parts', () => {
    test('counts file, input_file, and document parts as fixed overhead without truncating snapshots', () => {
        const hugeBase64 = 'A'.repeat(20000);
        const hugeDataUrl = `data:application/pdf;base64,${hugeBase64}`;
        const req = {
            user: { profile: { handle: 'inspector-file-test' } },
            body: {
                chat_completion_source: 'openai',
                model: 'gpt-5',
                stream: false,
                messages: [
                    {
                        role: 'user',
                        content: [
                            { type: 'text', text: 'hello' },
                            { type: 'file', file: { filename: 'big.pdf', file_data: hugeDataUrl } },
                            { type: 'input_file', filename: 'second.pdf', file_data: hugeDataUrl },
                            {
                                type: 'document',
                                source: { type: 'base64', media_type: 'application/pdf', data: hugeBase64 },
                                title: 'third.pdf',
                            },
                        ],
                    },
                ],
            },
        };

        startInspection(/** @type {any} */ (req));
        const entry = findEntry(/** @type {any} */ (req));
        expect(entry).not.toBeNull();
        // 'hello' (5) + 3 * 100 = 305 (never adding hugeBase64.length)
        expect(entry.promptCharLength).toBe(305);
        // Full snapshot remains intact without silent truncation
        expect(entry.fullMessages[0].content[1].file.file_data).toBe(hugeDataUrl);
    });
});
