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
    eventSource: { emit: jest.fn(async () => {}), on: jest.fn(), makeFirst: jest.fn() },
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
    extensionSettings.connectionManager.selectedProfile = null;
    extensionSettings.connectionManager.profiles = [];
    openaiMod.oai_settings.chat_completion_source = 'openai';
    openaiMod.oai_settings.openai_model = 'gpt-4o';
    openaiMod.oai_settings.reverse_proxy = '';
    openaiMod.oai_settings.proxy_password = '';
    openaiMod.oai_settings.base_url = '';
    openaiMod.oai_settings.stream_openai = false;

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
});
