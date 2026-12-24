/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const jqSource = fs.readFileSync(path.resolve(__dirname, '../public/lib/jquery-3.5.1.min.js'), 'utf8');
new Function('window', 'document', jqSource).call(window, window, document);
globalThis.jQuery = window.jQuery;
globalThis.$ = window.$;
globalThis.CSS = { supports: () => false, escape: (s) => String(s ?? '') };
globalThis.Response ??= class Response {};
const toastrMock = { info: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() };
globalThis.toastr = toastrMock;

const setOnlineStatusMock = jest.fn();
const resultCheckStatusMock = jest.fn();
const extensionSettings = {
    connectionManager: {
        selectedProfile: null,
        profiles: [],
    },
};

jest.unstable_mockModule('../public/lib.js', () => ({
    default: {},
    lodash: {},
    Fuse: class {},
    DOMPurify: { sanitize: (s) => String(s ?? '') },
    hljs: {},
    localforage: { createInstance: () => ({ getItem: async () => null, setItem: async () => {}, removeItem: async () => {} }) },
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

function buildExportsStub(relPath) {
    const src = fs.readFileSync(path.resolve(__dirname, relPath), 'utf8');
    const names = new Set();
    for (const m of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
        names.add(m[1]);
    }
    for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
            const alias = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (alias) names.add(alias);
        }
    }
    const stub = {};
    for (const name of names) {
        stub[name] = jest.fn();
    }
    return stub;
}

const eventSourceEmitMock = jest.fn(async () => {});
jest.unstable_mockModule('../public/script.js', () => ({
    ...buildExportsStub('../public/script.js'),
    CONNECT_API_MAP: {
        openai: { selected: 'openai', source: 'openai' },
        claude: { selected: 'openai', source: 'claude' },
        makersuite: { selected: 'openai', source: 'makersuite' },
        custom: { selected: 'openai', source: 'custom' },
    },
    DEFAULT_PRINT_TIMEOUT: 50,
    chat: [],
    chat_metadata: {},
    characters: [{ name: 'Alice' }],
    cloneAsJsonWire: (x) => JSON.parse(JSON.stringify(x)),
    event_types: {
        CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
        CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
        CHAT_CHANGED: 'chat_changed',
        SETTINGS_UPDATED: 'settings_updated',
    },
    eventSource: { emit: eventSourceEmitMock, on: jest.fn(), makeFirst: jest.fn() },
    extension_prompt_roles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
    extension_prompt_types: { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
    getCharacterName: () => 'Alice',
    getCurrentChatId: () => 'chat-1',
    getExtensionPrompt: () => '',
    getExtensionPromptMaxDepth: () => 0,
    getMediaDisplay: () => '',
    getMediaIndex: () => 0,
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    is_send_press: false,
    main_api: 'openai',
    name1: 'Player',
    name2: 'Alice',
    resultCheckStatus: resultCheckStatusMock,
    setOnlineStatus: setOnlineStatusMock,
    substituteParams: (s) => String(s ?? ''),
    substituteParamsExtended: (s) => String(s ?? ''),
    system_message_types: {},
    this_chid: 0,
}));

jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    ...buildExportsStub('../public/scripts/group-chats.js'),
    getGroupNames: () => [],
    groups: [],
    selected_group: null,
}));
jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    ...buildExportsStub('../public/scripts/power-user.js'),
    collapseNewlines: (s) => String(s ?? ''),
    context_presets: [],
    forceCharacterEditorTokenize: jest.fn(),
    getContextSettings: () => ({}),
    getCustomStoppingStrings: () => [],
    persona_description_positions: { IN_PROMPT: 0 },
    power_user: {
        console_log_prompts: false,
        request_token_probabilities: false,
    },
}));
jest.unstable_mockModule('../public/scripts/secrets.js', () => ({
    ...buildExportsStub('../public/scripts/secrets.js'),
    SECRET_KEYS: { OPENAI: 'api_key_openai', CLAUDE: 'api_key_claude', CUSTOM: 'api_key_custom' },
    secret_state: {},
    writeSecret: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    ...buildExportsStub('../public/scripts/extensions.js'),
    extension_settings: extensionSettings,
}));
jest.unstable_mockModule('../public/scripts/tokenizers.js', () => ({
    ...buildExportsStub('../public/scripts/tokenizers.js'),
    countTokensOpenAIAsync: async () => 5,
    countTokensOpenAIItemsAsync: async (items) => items.map(() => 5),
    getEncodingTokenizerType: () => 'cl100k_base',
    getTokenizerModel: () => 'gpt-4o',
    tokenizers: {},
}));
jest.unstable_mockModule('../public/scripts/templates.js', () => ({
    ...buildExportsStub('../public/scripts/templates.js'),
    renderTemplateAsync: async () => '<div>confirm</div>',
}));
jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    ...buildExportsStub('../public/scripts/popup.js'),
    callGenericPopup: jest.fn(async () => 1),
    Popup: { show: { confirm: jest.fn(async () => true) } },
    POPUP_RESULT: { AFFIRMATIVE: 1 },
    POPUP_TYPE: { CONFIRM: 1 },
}));
jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    ...buildExportsStub('../public/scripts/i18n.js'),
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
    translate: (s) => String(s ?? ''),
}));
jest.unstable_mockModule('../public/scripts/tool-calling.js', () => ({
    ...buildExportsStub('../public/scripts/tool-calling.js'),
    ToolManager: {
        isToolCallingSupported: () => false,
        canPerformToolCalls: () => false,
        getStreamingPreviewTargets: () => [],
    },
}));
jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => {
    const map = new Map();
    return {
        accountStorage: {
            getItem: (k) => map.get(k) ?? null,
            setItem: (k, v) => map.set(k, String(v)),
        },
    };
});
jest.unstable_mockModule('../public/scripts/world-info.js', () => ({
    ...buildExportsStub('../public/scripts/world-info.js'),
    PRESET_LINKED_LOREBOOK_KEY: 'linked_lorebook',
    maybeDeleteLinkedLorebookForPresetDeletion: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/undo-toast.js', () => ({
    showUndoToast: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/textgen-models.js', () => ({
    ...buildExportsStub('../public/scripts/textgen-models.js'),
}));
jest.unstable_mockModule('../public/scripts/st-context.js', () => ({
    ...buildExportsStub('../public/scripts/st-context.js'),
    getContext: () => ({ chat: [], characterId: 0, characters: [{ name: 'Alice' }] }),
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (x) => x },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: {},
    SlashCommandArgument: { fromProps: (x) => x },
    SlashCommandNamedArgument: { fromProps: (x) => x },
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandEnumValue.js', () => ({
    SlashCommandEnumValue: class {},
    enumTypes: {},
}));
jest.unstable_mockModule('../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: new Proxy({}, { get: () => () => () => [] }),
    enumIcons: {},
}));
jest.unstable_mockModule('../public/scripts/sse-stream.js', () => ({
    getEventSourceStream: jest.fn(),
}));
jest.unstable_mockModule('../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => null,
}));
jest.unstable_mockModule('../public/scripts/ws-delivery.js', () => ({
    bindLukerResponseMeta: jest.fn(),
    getLukerResponseMeta: jest.fn(() => null),
    onLukerResponseMeta: jest.fn(() => () => {}),
    wsFetch: jest.fn(),
}));

let openaiMod;
let lastUsageMod;
let fetchMock;

beforeAll(async () => {
    document.body.innerHTML = fs.readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8');
    Object.defineProperty(globalThis, 'toastr', { value: toastrMock, writable: true, configurable: true });
    lastUsageMod = await import('../public/scripts/last-usage.js');
    openaiMod = await import('../public/scripts/openai.js');
    openaiMod.setupChatCompletionPromptManager(openaiMod.oai_settings);
    openaiMod.promptManager.activeCharacter = { id: 100001, data: { name: 'Alice' }, name: 'Alice' };
});

beforeEach(() => {
    setOnlineStatusMock.mockClear();
    resultCheckStatusMock.mockClear();
    toastrMock.error.mockClear();
    eventSourceEmitMock.mockReset();
    eventSourceEmitMock.mockImplementation(async () => {});
    delete openaiMod.oai_settings.custom_provider_state;
    extensionSettings.connectionManager.selectedProfile = null;
    extensionSettings.connectionManager.profiles = [];
    openaiMod.oai_settings.chat_completion_source = 'openai';
    openaiMod.oai_settings.openai_model = 'gpt-4o';
    openaiMod.oai_settings.reverse_proxy = '';
    openaiMod.oai_settings.proxy_password = '';
    openaiMod.oai_settings.base_url = '';
    openaiMod.oai_settings.stream_openai = false;
    openaiMod.oai_settings.openai_token_limit_parameter = 'auto';

    const payload = {
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    };
    fetchMock = jest.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
        json: async () => payload,
        text: async () => JSON.stringify(payload),
    }));
    globalThis.fetch = fetchMock;
});

describe('openai.js main profile secret_id binding and isolated request state isolation', () => {
    test('sendOpenAIRequest binds active main Connection Profile secret_id when non-proxied and omits it in direct/proxied/explicit-override modes', async () => {
        extensionSettings.connectionManager.selectedProfile = 'p-main-oai';
        extensionSettings.connectionManager.profiles = [
            { id: 'p-main-oai', mode: 'cc', name: 'Main OAI', api: 'openai', 'secret-id': 'sec-main-bound' },
        ];

        // 1. Main chat / follow-main request forwards active profile's secret_id
        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-1',
        });
        const mainSent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(mainSent.secret_id).toBe('sec-main-bound');

        // 2. Explicit connection override without secret_id must NOT steal main profile's secret_id
        await openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-2',
            apiSettingsOverride: {
                chat_completion_source: 'custom',
                custom_url: 'http://127.0.0.1:11434/v1',
            },
        });
        const isolatedSent = JSON.parse(fetchMock.mock.calls[1][1].body);
        expect(isolatedSent).not.toHaveProperty('secret_id');

        // 3. Reverse-proxy mode on main chat must NOT forward secret_id
        openaiMod.oai_settings.reverse_proxy = 'https://proxy.example/v1';
        openaiMod.oai_settings.proxy_password = 'pw';
        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-3',
        });
        const proxiedSent = JSON.parse(fetchMock.mock.calls[2][1].body);
        expect(proxiedSent).not.toHaveProperty('secret_id');

        // 4. Traditional keyless/direct mode (no selected profile) omits secret_id
        extensionSettings.connectionManager.selectedProfile = null;
        openaiMod.oai_settings.reverse_proxy = '';
        openaiMod.oai_settings.proxy_password = '';
        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-4',
        });
        const directSent = JSON.parse(fetchMock.mock.calls[3][1].body);
        expect(directSent).not.toHaveProperty('secret_id');
    });

    test('isolated request validates its own reverse_proxy instead of global oai_settings.reverse_proxy and never mutates global online status', async () => {
        // Global reverse_proxy is malformed, but isolated request uses no proxy -> must succeed!
        openaiMod.oai_settings.reverse_proxy = 'not-a-url';
        await expect(openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-ok',
            requestScope: 'extension_internal',
            apiSettingsOverride: {
                chat_completion_source: 'openai',
                reverse_proxy: '',
            },
        })).resolves.toBeDefined();
        expect(setOnlineStatusMock).not.toHaveBeenCalled();

        // Conversely, global reverse_proxy is empty, while isolated request has an invalid reverse_proxy -> must reject WITHOUT setting global online status to no_connection!
        openaiMod.oai_settings.reverse_proxy = '';
        await expect(openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-bad-proxy',
            requestScope: 'extension_internal',
            apiSettingsOverride: {
                chat_completion_source: 'openai',
                reverse_proxy: 'malformed-isolated-proxy',
            },
        })).rejects.toThrow();
        expect(setOnlineStatusMock).not.toHaveBeenCalled();
        expect(resultCheckStatusMock).not.toHaveBeenCalled();
    });

    test('ChatCompletion.getChat, MessageCollection.getChat, and prepareOpenAIMessages shape messages for target source and preserve global openai_messages_count on isolated overrides', async () => {
        // Global source is 'openai', which strips Claude native blocks
        openaiMod.oai_settings.chat_completion_source = 'openai';

        const msg = await openaiMod.Message.createAsync('assistant', 'Hello', 'm-1');
        msg.native_content_blocks = [{ type: 'thinking', thinking: 'plan', signature: 'sig-1' }, { type: 'text', text: 'Hello' }];
        msg.reasoning_blocks = [{ type: 'thinking', thinking: 'plan', signature: 'sig-1' }];

        const collection = new openaiMod.MessageCollection('chatHistory', msg);
        expect(collection.getChat('claude')[0].native_content_blocks).toEqual(msg.native_content_blocks);
        expect(collection.getChat('openai')[0].native_content_blocks).toBeUndefined();

        const cc = new openaiMod.ChatCompletion();
        cc.messages.add(collection);
        expect(cc.getChat('claude')[0].native_content_blocks).toEqual(msg.native_content_blocks);

        // Run a non-isolated prepareOpenAIMessages to establish a known global openai_messages_count
        openaiMod.setOpenAIMessages([
            { role: 'user', content: 'Main U1' },
            { role: 'assistant', content: 'Main A1' },
        ]);
        await openaiMod.prepareOpenAIMessages({
            name2: 'Alice',
            charDescription: 'Desc',
            charPersonality: '',
            scenario: '',
            worldInfoBeforeEntries: [],
            worldInfoAfterEntries: [],
            bias: '',
            type: 'normal',
            quietPrompt: '',
            quietImage: null,
            extensionPrompts: {},
            cyclePrompt: '',
            messages: [
                { role: 'user', content: 'Main U1' },
                { role: 'assistant', content: 'Main A1' },
            ],
            messageExamples: [],
        }, false);
        const mainCount = openaiMod.openai_messages_count;
        expect(mainCount).toBeGreaterThanOrEqual(2);

        // Now run an isolated prepareOpenAIMessages targeting 'claude' with 1 message that carries Claude native_content_blocks
        const isolatedSettings = structuredClone(openaiMod.oai_settings);
        isolatedSettings.chat_completion_source = 'claude';
        const [isolatedChat] = await openaiMod.prepareOpenAIMessages({
            name2: 'Alice',
            charDescription: 'Desc',
            charPersonality: '',
            scenario: '',
            worldInfoBeforeEntries: [],
            worldInfoAfterEntries: [],
            bias: '',
            type: 'quiet',
            quietPrompt: '',
            quietImage: null,
            extensionPrompts: {},
            cyclePrompt: '',
            messages: [
                {
                    role: 'assistant',
                    content: 'Claude turn',
                    native_content_blocks: [{ type: 'thinking', thinking: 't', signature: 's' }, { type: 'text', text: 'Claude turn' }],
                },
            ],
            messageExamples: [],
            presetSettings: isolatedSettings,
        }, false);

        const claudeTurn = isolatedChat.find(m => m.role === 'assistant' && m.content === 'Claude turn');
        expect(claudeTurn).toBeDefined();
        expect(claudeTurn.native_content_blocks).toEqual([
            { type: 'thinking', thinking: 't', signature: 's' },
            { type: 'text', text: 'Claude turn' },
        ]);
        // Global openai_messages_count must remain untouched by the isolated override
        expect(openaiMod.openai_messages_count).toBe(mainCount);
    });

    test('isolated apiSettingsOverride without apiPresetName never inherits main selectedProfile network-proxy, request-timeout, max-request-retries, or rpm-limit', async () => {
        extensionSettings.connectionManager.selectedProfile = 'p-main';
        extensionSettings.connectionManager.profiles = [
            {
                id: 'p-main',
                mode: 'cc',
                name: 'Main Proxied',
                api: 'openai',
                'network-proxy': 'http://127.0.0.1:7890',
                'request-timeout': 15,
                'max-request-retries': 2,
                'rpm-limit': 60,
            },
        ];

        // Return 503 to verify retries are NOT inherited from p-main
        let attempts = 0;
        fetchMock.mockImplementation(async () => {
            attempts += 1;
            return {
                ok: false,
                status: 503,
                statusText: 'Service Unavailable',
                url: '/api/backends/chat-completions/generate',
                headers: {
                    get: () => null,
                    entries: () => [][Symbol.iterator](),
                },
                text: async () => JSON.stringify({ error: { message: 'Upstream 503' } }),
            };
        });

        await expect(openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            requestScope: 'extension_internal',
            apiSettingsOverride: {
                chat_completion_source: 'custom',
                custom_url: 'http://127.0.0.1:11434/v1',
            },
        })).rejects.toThrow(/503/);

        expect(attempts).toBe(1);
        const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(sent).not.toHaveProperty('network_proxy');
        expect(sent.luker_generation?.request_timeout_ms).toBeUndefined();
    });

    test('manual #chat_completion_source change isolates base_url per source without leaking to reconnectOpenAi', () => {
        openaiMod.initOpenAI();
        openaiMod.oai_settings.base_urls_by_source = {};
        openaiMod.oai_settings.chat_completion_source = 'openai';
        openaiMod.oai_settings.base_url = '';
        window.jQuery('#chat_completion_source').val('openai');
        window.jQuery('#openai_base_url').val('https://oai-only-gateway.example/v1').trigger('input');
        expect(openaiMod.oai_settings.base_url).toBe('https://oai-only-gateway.example/v1');
        expect(openaiMod.oai_settings.base_urls_by_source.openai).toBe('https://oai-only-gateway.example/v1');

        // Switching to claude must clear active base_url instead of probing claude with OpenAI's URL
        window.jQuery('#chat_completion_source').val('claude').trigger('change', { skipReconnect: true });
        expect(openaiMod.oai_settings.chat_completion_source).toBe('claude');
        expect(openaiMod.oai_settings.base_url).toBe('');
        expect(window.jQuery('#openai_base_url').val()).toBe('');

        // Setting a claude base_url and switching back to openai restores OpenAI's own slot
        window.jQuery('#openai_base_url').val('https://claude-only-gateway.example/v1').trigger('input');
        window.jQuery('#chat_completion_source').val('openai').trigger('change', { skipReconnect: true });
        expect(openaiMod.oai_settings.base_url).toBe('https://oai-only-gateway.example/v1');
        expect(window.jQuery('#openai_base_url').val()).toBe('https://oai-only-gateway.example/v1');
        expect(openaiMod.oai_settings.base_urls_by_source.claude).toBe('https://claude-only-gateway.example/v1');
    });

    test('background quiet, extension_internal, and transientSessionId requests never clear or overwrite main-chat lastUsage', async () => {
        const mainUsage = { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 };
        const bgUsage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };

        fetchMock.mockImplementation(async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
            json: async () => ({
                choices: [{ message: { role: 'assistant', content: 'main' }, finish_reason: 'stop' }],
                usage: mainUsage,
            }),
            text: async () => '{}',
        }));

        // Main chat request populates lastUsage
        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'hi' }], new AbortController().signal, {});
        expect(lastUsageMod.peekLastUsage()).toEqual(mainUsage);

        // Background responses carry different usage — none may clear or overwrite mainUsage
        fetchMock.mockImplementation(async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
            json: async () => ({
                choices: [{ message: { role: 'assistant', content: 'bg' }, finish_reason: 'stop' }],
                usage: bgUsage,
            }),
            text: async () => '{}',
        }));

        await openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'bg1' }], new AbortController().signal, {});
        expect(lastUsageMod.peekLastUsage()).toEqual(mainUsage);

        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'bg2' }], new AbortController().signal, {
            requestScope: 'extension_internal',
        });
        expect(lastUsageMod.peekLastUsage()).toEqual(mainUsage);

        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'bg3' }], new AbortController().signal, {
            transientSessionId: 'ts-isolated-usage',
        });
        expect(lastUsageMod.peekLastUsage()).toEqual(mainUsage);
    });

    test('extension_internal multi-round tool history preserves native_parts, native_content_blocks, and responses_output_items untouched', async () => {
        const toolTurnMessages = [
            { role: 'user', content: 'Run tool' },
            {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
                native_parts: [{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'g-thought-sig' }],
                native_content_blocks: [{ type: 'thinking', thinking: 'plan', signature: 'c-sig' }, { type: 'tool_use', id: 'tc1', name: 'lookup', input: {} }],
                responses_output_items: [{ type: 'function_call', call_id: 'tc1', name: 'lookup', arguments: '{}' }],
            },
            { role: 'tool', tool_call_id: 'tc1', content: 'done' },
        ];

        await openaiMod.sendOpenAIRequest('quiet', toolTurnMessages, new AbortController().signal, {
            requestScope: 'extension_internal',
            apiSettingsOverride: { chat_completion_source: 'makersuite' },
        });

        const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(sent.messages[1].native_parts).toEqual(toolTurnMessages[1].native_parts);
        expect(sent.messages[1].native_content_blocks).toEqual(toolTurnMessages[1].native_content_blocks);
        expect(sent.messages[1].responses_output_items).toEqual(toolTurnMessages[1].responses_output_items);
        expect(eventSourceEmitMock).not.toHaveBeenCalled();
    });

    test('frontend hook destructuring away reasoning strips bound signatures and native envelopes before dispatch', async () => {
        let droppedReasoning = '';
        eventSourceEmitMock.mockImplementation(async (eventName, payload) => {
            if (eventName === 'chat_completion_settings_ready' && Array.isArray(payload?.messages)) {
                const { reasoning, ...rest } = payload.messages[1];
                droppedReasoning = reasoning;
                payload.messages[1] = rest;
            }
        });

        await openaiMod.sendOpenAIRequest('normal', [
            { role: 'user', content: 'hi' },
            {
                role: 'assistant',
                content: 'answer',
                reasoning: 'secret thought',
                signature: 'sig-1',
                reasoning_blocks: [{ type: 'thinking', thinking: 'secret thought', signature: 'c-sig' }],
                reasoning_details: [{ type: 'reasoning.encrypted', id: 'rd-1', data: 'enc' }],
                native_content_blocks: [{ type: 'thinking', thinking: 'secret thought', signature: 'c-sig' }, { type: 'text', text: 'answer' }],
                native_parts: [{ thought: true, text: 'secret thought' }, { text: 'answer', thoughtSignature: 'g-sig' }],
                responses_output_items: [{ type: 'reasoning', id: 'r1', encrypted_content: 'enc' }],
            },
        ], new AbortController().signal, {
            apiSettingsOverride: { chat_completion_source: 'claude' },
        });

        const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(droppedReasoning).toBe('secret thought');
        expect(sent.messages[1].reasoning).toBeUndefined();
        expect(sent.messages[1].signature).toBeUndefined();
        expect(sent.messages[1].reasoning_blocks).toBeUndefined();
        expect(sent.messages[1].reasoning_details).toBeUndefined();
        expect(sent.messages[1].native_content_blocks).toBeUndefined();
        expect(sent.messages[1].native_parts).toBeUndefined();
        expect(sent.messages[1].responses_output_items).toBeUndefined();
    });

    test('getSettingsForRequest honors explicit Custom overrides over profile snapshot and clears inherited custom_provider_state on direct secret_id override', async () => {
        extensionSettings.connectionManager.profiles = [
            {
                id: 'p-custom-v1',
                mode: 'cc',
                name: 'Managed Custom',
                api: 'custom',
                model: 'profile-old-model',
                'api-url': 'https://custom.example/v1',
                'custom-connection': {
                    version: 1,
                    settings: {
                        custom_url: 'https://custom.example/v1',
                        custom_model: 'profile-old-model',
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                    provider: null,
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: false },
                    credential: { mode: 'none' },
                },
            },
        ];

        // 1. Explicit apiSettingsOverride.custom_model must win over profile snapshot's old custom_model
        await openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            requestScope: 'extension_internal',
            apiPresetName: 'Managed Custom',
            apiSettingsOverride: {
                custom_model: 'override-new-model',
            },
        });
        const firstSent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(firstSent.model).toBe('override-new-model');
        expect(firstSent.custom_url).toBe('https://custom.example/v1');

        // 2. Direct apiSettingsOverride with secret_id (and without custom_provider_state) must drop inherited oai_settings.custom_provider_state
        openaiMod.oai_settings.chat_completion_source = 'custom';
        openaiMod.oai_settings.custom_url = 'https://main-managed.example/v1';
        openaiMod.oai_settings.custom_model = 'main-model';
        openaiMod.oai_settings.custom_provider_state = {
            version: 1,
            active: {
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'none' },
            },
            manual: null,
            drafts: {},
        };

        await openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            requestScope: 'extension_internal',
            apiSettingsOverride: {
                chat_completion_source: 'custom',
                secret_id: 'sec-isolated-custom',
            },
        });
        const secondSent = JSON.parse(fetchMock.mock.calls[1][1].body);
        expect(secondSent.secret_id).toBe('sec-isolated-custom');
        expect(secondSent.custom_auth).toBeUndefined();
    });

    test('keyless custom-endpoint cc profiles emit strict_secret_id: true in both active main and isolated apiPresetName requests', async () => {
        extensionSettings.connectionManager.profiles = [
            {
                id: 'p-keyless-oai',
                mode: 'cc',
                name: 'Keyless Local Gateway',
                api: 'openai',
                model: 'local-qwen',
                'base-url': 'http://127.0.0.1:8080/v1',
            },
            {
                id: 'p-keyed-oai',
                mode: 'cc',
                name: 'Keyed Gateway',
                api: 'openai',
                model: 'gpt-4o',
                'base-url': 'https://gw.example/v1',
                'secret-id': 'sec-gw-1',
            },
        ];

        // 1. Selected as main profile -> emits strict_secret_id: true without secret_id
        extensionSettings.connectionManager.selectedProfile = 'p-keyless-oai';
        openaiMod.oai_settings.chat_completion_source = 'openai';
        openaiMod.oai_settings.base_url = 'http://127.0.0.1:8080/v1';
        await openaiMod.sendOpenAIRequest('normal', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-keyless-main',
        });
        const mainBody = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(mainBody.strict_secret_id).toBe(true);
        expect(mainBody).not.toHaveProperty('secret_id');

        // 2. Main profile is keyed, isolated background request calls keyless profile by name -> emits strict_secret_id: true
        extensionSettings.connectionManager.selectedProfile = 'p-keyed-oai';
        await openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            requestScope: 'extension_internal',
            apiPresetName: 'Keyless Local Gateway',
        });
        const isolatedBody = JSON.parse(fetchMock.mock.calls[1][1].body);
        expect(isolatedBody.base_url).toBe('http://127.0.0.1:8080/v1');
        expect(isolatedBody.strict_secret_id).toBe(true);
        expect(isolatedBody).not.toHaveProperty('secret_id');
    });

    test('sendOpenAIRequest throws on missing or non-cc apiPresetName instead of falling back to main connection', async () => {
        extensionSettings.connectionManager.profiles = [
            { id: 'p-tc', mode: 'tc', name: 'OnlyTC', api: 'textgenerationwebui', model: 'llama' },
        ];
        await expect(
            openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
                requestScope: 'extension_internal',
                apiPresetName: 'DoesNotExist',
            }),
        ).rejects.toThrow(/not found/i);

        await expect(
            openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
                requestScope: 'extension_internal',
                apiPresetName: 'OnlyTC',
            }),
        ).rejects.toThrow(/unsupported mode/i);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('isImageInliningSupported ignores global non-openai main_api when given an isolated settings snapshot', () => {
        const isolated = { ...openaiMod.oai_settings, chat_completion_source: 'openai', openai_model: 'gpt-4o' };
        expect(openaiMod.isImageInliningSupported(isolated)).toBe(true);
    });

    test('sendOpenAIRequest forwards the selected OpenAI token limit parameter to the backend', async () => {
        const settings = {
            ...openaiMod.oai_settings,
            chat_completion_source: 'openai',
            openai_token_limit_parameter: 'max_tokens',
        };
        const payload = { chat_completion_source: 'openai', model: 'gpt-5.6', max_tokens: 300 };
        openaiMod.applyOpenAITokenLimit(payload, settings, 300);
        expect(payload).toEqual({
            chat_completion_source: 'openai',
            model: 'gpt-5.6',
            openai_token_limit_parameter: 'max_tokens',
            max_tokens: 300,
        });

        const completionPayload = { chat_completion_source: 'openai', model: 'gpt-4o', max_tokens: 300 };
        openaiMod.applyOpenAITokenLimit(completionPayload, {
            ...settings,
            openai_token_limit_parameter: 'max_completion_tokens',
        }, 300);
        expect(completionPayload).toEqual({
            chat_completion_source: 'openai',
            model: 'gpt-4o',
            openai_token_limit_parameter: 'max_completion_tokens',
            max_completion_tokens: 300,
        });

        const autoPayload = { chat_completion_source: 'openai', model: 'gpt-7', max_tokens: 300 };
        openaiMod.applyOpenAITokenLimit(autoPayload, { ...settings, openai_token_limit_parameter: 'auto' }, 300);
        expect(autoPayload).toEqual({
            chat_completion_source: 'openai',
            model: 'gpt-7',
            openai_token_limit_parameter: 'auto',
            max_completion_tokens: 300,
        });

        const openrouterPayload = { chat_completion_source: 'openrouter', model: 'openai/gpt-7', max_tokens: 300 };
        openaiMod.applyOpenAITokenLimit(openrouterPayload, settings, 300);
        expect(openrouterPayload).toEqual({ chat_completion_source: 'openrouter', model: 'openai/gpt-7', max_tokens: 300 });

        openaiMod.oai_settings.chat_completion_source = 'openai';
        openaiMod.oai_settings.openai_model = 'gpt-5.6';
        openaiMod.oai_settings.openai_token_limit_parameter = 'max_tokens';
        openaiMod.oai_settings.openai_max_tokens = 333;
        await openaiMod.sendOpenAIRequest('quiet', [{ role: 'user', content: 'hi' }], new AbortController().signal, {
            transientSessionId: 'ts-token-limit',
            requestScope: 'extension_internal',
        });
        const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(sent.openai_token_limit_parameter).toBe('max_tokens');
        expect(sent.max_tokens).toBe(333);
        expect(sent).not.toHaveProperty('max_completion_tokens');
    });
});
