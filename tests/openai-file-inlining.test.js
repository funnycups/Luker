/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createRequire } from 'node:module';
import { TextDecoder, TextEncoder } from 'node:util';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });
globalThis.CSS ??= { supports: () => false, escape: (s) => String(s).replace(/([^\w-])/g, '\\$1') };
const require = createRequire(import.meta.url);
jest.unstable_mockModule('fflate', () => require('fflate'));

const EXTRA_SCRIPT_EXPORTS = [
    'completeOnboardingPrompt',
    'getPerformanceWatchdog',
    'handleBeforeUnload',
    'isChatTransitionInProgress',
    'isRunningInLukerAndroidApp',
    'isRunningInLukerHarmonyApp',
    'listPresetDocuments',
    'maybeApplyCharacterBoundPreset',
    'readPresetDocument',
    'registerStartupOnboardingPrompt',
    'shouldWarnBeforeUnload',
    'syncAfterBatchLorebooksMutated',
    'wasFirstRunAtBoot',
    'whenFirstRunOnboardingDone',
];

function makeJQueryWrapper(target) {
    if (typeof target === 'function') {
        return undefined;
    }
    const elements = typeof target === 'string'
        ? (target.trim().startsWith('<') ? [] : Array.from(document.querySelectorAll(target)))
        : (target ? [target] : []);
    const api = {
        0: elements[0],
        length: elements.length,
        on: () => api,
        off: () => api,
        val(v) {
            if (v === undefined) return elements[0]?.value ?? '';
            for (const el of elements) el.value = v;
            return api;
        },
        prop(name, val) {
            if (arguments.length === 1) return elements[0]?.[name];
            for (const el of elements) if (el) el[name] = val;
            return api;
        },
        attr(name, val) {
            if (arguments.length === 1) return elements[0]?.getAttribute?.(name) ?? '';
            for (const el of elements) el?.setAttribute?.(name, String(val ?? ''));
            return api;
        },
        hasClass: () => false,
        addClass: () => api,
        removeClass: () => api,
        toggleClass: () => api,
        toggle: () => api,
        show: () => api,
        hide: () => api,
        empty: () => api,
        append: () => api,
        text: () => api,
        html: () => api,
        each: () => api,
        find: () => api,
        trigger: () => api,
        children: () => api,
        sortable: () => api,
        first: () => api,
        slideUp: () => api,
        slideDown: () => api,
        closest: () => api,
        data: () => undefined,
        css: () => api,
    };
    return api;
}
makeJQueryWrapper.escapeSelector = (s) => String(s ?? '');
makeJQueryWrapper.ajax = jest.fn(async (opts) => {
    const parsed = typeof opts?.data === 'string' ? JSON.parse(opts.data) : [];
    const items = Array.isArray(parsed) ? parsed : [parsed];
    if (String(opts?.url || '').includes('batch')) {
        return { token_counts: items.map(() => 12) };
    }
    return { token_count: 12 };
});
globalThis.$ = makeJQueryWrapper;
globalThis.jQuery = makeJQueryWrapper;

const toastr = {
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
    success: jest.fn(),
    clear: jest.fn(),
};
globalThis.toastr = toastr;

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries([...SCRIPT_EXPORT_NAMES, ...EXTRA_SCRIPT_EXPORTS].map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    EXTENSIONS_CLIENT_VERSION: 'SillyTavern:1.12.0',
    animation_duration: 0,
    characters: [{ name: 'Assistant', avatar: 'assistant.png' }],
    chat: [],
    chat_metadata: {},
    event_types: {
        CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
    },
    eventSource: { on: () => {}, off: () => {}, once: () => {}, emit: async () => {}, makeFirst: () => {} },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { NONE: 0, IN_PROMPT: 1, IN_CHAT: 2 },
    extension_prompts: {},
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    getTokenCountAsync: async (text) => Math.max(1, Math.ceil(String(text || '').length / 4)),
    getTokenCountsAsync: async (items) => items.map(item => Math.max(1, Math.ceil(String(item || '').length / 4))),
    main_api: 'openai',
    max_context: 8192,
    name1: 'User',
    name2: 'Assistant',
    online_status: 'no_connection',
    saveSettings: async () => ({ ok: true }),
    saveSettingsDebounced: jest.fn(),
    substituteParams: (str) => String(str ?? ''),
    substituteParamsExtended: (str) => String(str ?? ''),
    this_chid: 0,
}));

const trackedIntervals = [];
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args);
    trackedIntervals.push(handle);
    return handle;
};

/** @type {import('../public/scripts/openai.js')} */
let openaiMod;
const originalFetch = globalThis.fetch;

function mountPromptManagerFixture() {
    const p = 'completion_';
    const elements = [
        ['div', 'completion_prompt_manager'],
        ['ul', 'completion_prompt_manager_list'],
        ['textarea', 'main_prompt_quick_edit_textarea'],
        ['textarea', 'nsfw_prompt_quick_edit_textarea'],
        ['textarea', 'jailbreak_prompt_quick_edit_textarea'],
        ['input', 'openai_max_context'],
        ['input', 'openai_max_tokens'],
        ['div', `${p}prompt_manager_popup`],
        ['div', `${p}prompt_manager_popup_edit`],
        ['div', `${p}prompt_manager_popup_inspect`],
        ['ul', `${p}prompt_manager_popup_entry_form_inspect_list`],
        ['button', `${p}prompt_manager_popup_entry_form_save`],
        ['button', `${p}prompt_manager_popup_entry_form_reset`],
        ['button', `${p}prompt_manager_popup_entry_form_close`],
        ['button', `${p}prompt_manager_popup_close_button`],
        ['textarea', `${p}prompt_manager_popup_entry_form_name`],
        ['select', `${p}prompt_manager_popup_entry_form_role`],
        ['textarea', `${p}prompt_manager_popup_entry_form_prompt`],
        ['select', `${p}prompt_manager_popup_entry_form_injection_position`],
        ['input', `${p}prompt_manager_popup_entry_form_injection_depth`],
        ['input', `${p}prompt_manager_popup_entry_form_injection_order`],
        ['select', `${p}prompt_manager_popup_entry_form_injection_trigger`],
        ['div', `${p}prompt_manager_depth_block`],
        ['div', `${p}prompt_manager_order_block`],
        ['div', `${p}prompt_manager_attach_block`],
        ['select', `${p}prompt_manager_popup_entry_form_attach_role`],
        ['input', `${p}prompt_manager_popup_entry_form_attach_index`],
        ['select', `${p}prompt_manager_popup_entry_form_attach_side`],
        ['input', `${p}prompt_manager_popup_entry_form_forbid_overrides`],
        ['div', `${p}prompt_manager_forbid_overrides_block`],
        ['input', `${p}prompt_manager_popup_entry_form_plugin_extra`],
        ['div', `${p}prompt_manager_popup_entry_source_block`],
        ['span', `${p}prompt_manager_popup_entry_source`],
    ];
    for (const [tag, id] of elements) {
        const el = document.createElement(tag);
        el.id = id;
        document.body.appendChild(el);
    }
}

beforeAll(async () => {
    mountPromptManagerFixture();
    await import('../public/scripts/RossAscends-mods.js');
    openaiMod = await import('../public/scripts/openai.js');
    globalThis.setInterval = realSetInterval;
    for (const handle of trackedIntervals) {
        handle?.unref?.();
        clearInterval(handle);
    }
    openaiMod.setupChatCompletionPromptManager(openaiMod.oai_settings);
    openaiMod.promptManager.activeCharacter = { id: 100001, name: 'Assistant', avatar: 'assistant.png' };
});

beforeEach(() => {
    jest.clearAllMocks();
    globalThis.toastr = toastr;
});

afterEach(() => {
    globalThis.fetch = originalFetch;
});

function makeFetchBlobMock(byUrl) {
    const requestedUrls = [];
    globalThis.fetch = jest.fn(async (url) => {
        requestedUrls.push(String(url));
        const entry = byUrl[String(url)];
        if (!entry) {
            return { ok: false, status: 404, statusText: 'Not Found' };
        }
        if (entry.throwError) {
            throw entry.throwError;
        }
        return {
            ok: true,
            status: 200,
            statusText: 'OK',
            blob: async () => new Blob([entry.bytes], { type: entry.blobType }),
        };
    });
    return requestedUrls;
}

describe('getFileInlining and isFileInliningSupported', () => {
    test('evaluates protocol support and media_inlining toggle cleanly', () => {
        const { chat_completion_sources, getFileInlining, isFileInliningSupported } = openaiMod;

        for (const source of [
            chat_completion_sources.OPENAI,
            chat_completion_sources.OPENAI_RESPONSES,
            chat_completion_sources.CLAUDE,
            chat_completion_sources.MAKERSUITE,
            chat_completion_sources.VERTEXAI,
            chat_completion_sources.OPENROUTER,
            chat_completion_sources.CUSTOM,
        ]) {
            expect(getFileInlining({ media_inlining: true, chat_completion_source: source })).toBe(true);
            expect(isFileInliningSupported({ media_inlining: true, chat_completion_source: source })).toBe(true);
            expect(getFileInlining({ media_inlining: false, chat_completion_source: source })).toBe(false);
        }

        expect(getFileInlining({
            media_inlining: true,
            chat_completion_source: chat_completion_sources.COHERE,
        })).toBe(false);
    });
});

describe('Message.prototype.addFile', () => {
    test('fetches document bytes via encoded URL, restores canonical MIME, and appends canonical file part', async () => {
        const pdfBytes = Buffer.from('%PDF-1.7 test-pdf');
        const pptxBytes = Buffer.from('PK\x03\x04test-pptx');
        const requestedUrls = makeFetchBlobMock({
            '/user/files/%E6%8A%A5%E5%91%8A%20%231%25.pdf': {
                bytes: pdfBytes,
                blobType: 'application/pdf',
            },
            '/user/files/1700_deck.pptx': {
                bytes: pptxBytes,
                blobType: 'application/octet-stream',
            },
        });

        const msg = new openaiMod.Message('user', 'Please review these documents.', 'chatHistory-1');

        const okPdf = await msg.addFile({
            url: '/user/files/报告 #1%.pdf',
            name: '报告 #1%.pdf',
            mimeType: 'application/pdf',
            binary: true,
        });
        expect(okPdf).toBe(true);

        const okPptx = await msg.addFile({
            url: '/user/files/1700_deck.pptx',
            name: 'Quarterly Deck.pptx',
            mimeType: 'application/octet-stream',
            binary: true,
        });
        expect(okPptx).toBe(true);

        expect(requestedUrls).toEqual([
            '/user/files/%E6%8A%A5%E5%91%8A%20%231%25.pdf',
            '/user/files/1700_deck.pptx',
        ]);

        const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        expect(msg.content).toEqual([
            { type: 'text', text: 'Please review these documents.' },
            {
                type: 'file',
                file: {
                    filename: '报告 #1%.pdf',
                    file_data: `data:application/pdf;base64,${pdfBytes.toString('base64')}`,
                },
            },
            {
                type: 'file',
                file: {
                    filename: 'Quarterly Deck.pptx',
                    file_data: `data:${pptxMime};base64,${pptxBytes.toString('base64')}`,
                },
            },
        ]);

        // Tokenizer payload must never receive raw base64 file_data
        const tokenPayload = msg.toTokenCountPayload();
        expect(tokenPayload.content).toBe('Please review these documents.');
    });

    test('infers filename from URL basename when fileMeta.name is omitted', async () => {
        const docxBytes = Buffer.from('PK\x03\x04docx');
        makeFetchBlobMock({
            '/user/files/123_summary.docx': {
                bytes: docxBytes,
                blobType: '',
            },
        });

        const msg = new openaiMod.Message('user', 'Read', 'chatHistory-2');
        const ok = await msg.addFile({ url: '/user/files/123_summary.docx', binary: true });
        expect(ok).toBe(true);
        expect(msg.content[1]).toEqual({
            type: 'file',
            file: {
                filename: '123_summary.docx',
                file_data: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docxBytes.toString('base64')}`,
            },
        });
    });

    test('surfaces error toast on fetch failure when !dryRun and stays quiet on dryRun without mutating content', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        makeFetchBlobMock({});

        const msg = new openaiMod.Message('user', 'Check missing file', 'chatHistory-3');

        const dryOk = await msg.addFile({ url: '/user/files/missing.pdf', name: 'missing.pdf', binary: true }, { dryRun: true });
        expect(dryOk).toBe(false);
        expect(toastr.error).not.toHaveBeenCalled();
        expect(msg.content).toBe('Check missing file');

        const liveOk = await msg.addFile({ url: '/user/files/missing.pdf', name: 'missing.pdf', binary: true }, { dryRun: false });
        expect(liveOk).toBe(false);
        expect(toastr.error).toHaveBeenCalledTimes(1);
        expect(toastr.error.mock.calls[0][0]).toContain('/user/files/missing.pdf');
        expect(msg.content).toBe('Check missing file');

        errorSpy.mockRestore();
    });
});

describe('prepareOpenAIMessages native file attachment & warning surfacing', () => {
    function buildPresetSettings(overrides = {}) {
        return {
            ...openaiMod.oai_settings,
            openai_max_context: 8192,
            openai_max_tokens: 512,
            media_inlining: true,
            chat_completion_source: openaiMod.chat_completion_sources.OPENAI,
            prompts: [
                { identifier: 'main', name: 'Main Prompt', role: 'system', content: 'You are helpful.', system_prompt: true },
                { identifier: 'chatHistory', name: 'Chat History', marker: true, system_prompt: true },
            ],
            prompt_order: [
                {
                    character_id: 100001,
                    order: [
                        { identifier: 'main', enabled: true },
                        { identifier: 'chatHistory', enabled: true },
                    ],
                },
            ],
            ...overrides,
        };
    }

    async function runPrepare(messages, settings, dryRun = false) {
        const [prepared] = await openaiMod.prepareOpenAIMessages({
            name2: 'Assistant',
            charDescription: '',
            charPersonality: '',
            scenario: '',
            worldInfoBeforeEntries: '',
            worldInfoAfterEntries: '',
            bias: '',
            type: 'normal',
            quietPrompt: '',
            quietImage: '',
            extensionPrompts: {},
            cyclePrompt: '',
            systemPromptOverride: '',
            jailbreakPromptOverride: '',
            messages,
            messageExamples: [],
            presetSettings: settings,
        }, dryRun);
        if (toastr.error.mock.calls.length > 0) {
            throw new Error(`prepareOpenAIMessages reported error: ${JSON.stringify(toastr.error.mock.calls)}`);
        }
        return prepared;
    }

    test('attaches canonical file parts when file inlining is enabled without warning toasts', async () => {
        const pptxBytes = Buffer.from('PK\x03\x04slide-deck');
        makeFetchBlobMock({
            '/user/files/1_deck.pptx': {
                bytes: pptxBytes,
                blobType: 'application/octet-stream',
            },
        });

        const prepared = await runPrepare(
            [
                {
                    role: 'user',
                    content: 'Summarize the slides.',
                    files: [
                        {
                            url: '/user/files/1_deck.pptx',
                            name: 'Deck.pptx',
                            mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                            binary: true,
                        },
                    ],
                },
            ],
            buildPresetSettings({
                media_inlining: true,
                chat_completion_source: openaiMod.chat_completion_sources.OPENAI,
            }),
            false,
        );

        const userMsg = prepared.find(m => m.role === 'user');
        expect(Array.isArray(userMsg.content)).toBe(true);
        expect(userMsg.content).toContainEqual({
            type: 'file',
            file: {
                filename: 'Deck.pptx',
                file_data: `data:application/vnd.openxmlformats-officedocument.presentationml.presentation;base64,${pptxBytes.toString('base64')}`,
            },
        });
        expect(toastr.warning).not.toHaveBeenCalled();
    });

    test('warns on latest user message with unextractable binary doc when media_inlining is disabled', async () => {
        makeFetchBlobMock({});

        await runPrepare(
            [
                {
                    role: 'user',
                    content: 'Check this deck.',
                    files: [
                        {
                            url: '/user/files/1_deck.pptx',
                            name: 'Deck.pptx',
                            mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                            binary: true,
                        },
                    ],
                },
            ],
            buildPresetSettings({
                media_inlining: false,
                chat_completion_source: openaiMod.chat_completion_sources.OPENAI,
            }),
            false,
        );

        expect(toastr.warning).toHaveBeenCalledTimes(1);
        expect(toastr.warning.mock.calls[0][0]).toContain('Send inline media');
    });

    test('warns on latest user message with unextractable binary doc when API source does not support native files', async () => {
        makeFetchBlobMock({});

        await runPrepare(
            [
                {
                    role: 'user',
                    content: 'Check this deck on Cohere.',
                    files: [
                        {
                            url: '/user/files/1_deck.pptx',
                            name: 'Deck.pptx',
                            mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                            binary: true,
                        },
                    ],
                },
            ],
            buildPresetSettings({
                media_inlining: true,
                chat_completion_source: openaiMod.chat_completion_sources.COHERE,
            }),
            false,
        );

        expect(toastr.warning).toHaveBeenCalledTimes(1);
        expect(toastr.warning.mock.calls[0][0]).toContain('does not support native file attachments');
    });

    test('does not warn when media_inlining is disabled for PDF (handled by built-in text extractor) or during dryRun', async () => {
        makeFetchBlobMock({});

        await runPrepare(
            [
                {
                    role: 'user',
                    content: 'Extracted PDF text\n\nCheck this PDF.',
                    files: [
                        {
                            url: '/user/files/1_manual.pdf',
                            name: 'Manual.pdf',
                            mimeType: 'application/pdf',
                            binary: true,
                        },
                    ],
                },
            ],
            buildPresetSettings({
                media_inlining: false,
                chat_completion_source: openaiMod.chat_completion_sources.OPENAI,
            }),
            false,
        );
        expect(toastr.warning).not.toHaveBeenCalled();

        await runPrepare(
            [
                {
                    role: 'user',
                    content: 'Dry run with PPTX.',
                    files: [
                        {
                            url: '/user/files/1_deck.pptx',
                            name: 'Deck.pptx',
                            mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                            binary: true,
                        },
                    ],
                },
            ],
            buildPresetSettings({
                media_inlining: false,
                chat_completion_source: openaiMod.chat_completion_sources.OPENAI,
            }),
            true,
        );
        expect(toastr.warning).not.toHaveBeenCalled();
    });
});
