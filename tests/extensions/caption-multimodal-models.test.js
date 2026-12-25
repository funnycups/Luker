/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

const extensionSettings = {
    caption: {
        source: 'multimodal',
        multimodal_api: 'mistral',
        multimodal_model: '',
        allow_reverse_proxy: true,
        prompt: 'Describe this image.',
        template: '[{{caption}}]',
    },
    connectionManager: {
        selectedProfile: null,
        profiles: [],
    },
};

const oaiSettings = {
    chat_completion_source: 'mistralai',
    reverse_proxy: '',
    proxy_password: '',
    base_url: '',
    workers_ai_account_id: '',
};

const settingsHtml = fs.readFileSync(
    path.resolve(__dirname, '../../public/scripts/extensions/caption/settings.html'),
    'utf8',
);

jest.unstable_mockModule('../../public/script.js', () => ({
    CONNECT_API_MAP: {},
    appendMediaToMessage: jest.fn(),
    chat_metadata: {},
    eventSource: { on: jest.fn(), emit: jest.fn() },
    event_types: { APP_READY: 'app_ready', MESSAGE_SENT: 'message_sent', MESSAGE_FILE_EMBEDDED: 'message_file_embedded' },
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    saveChatConditional: jest.fn(),
    saveSettingsDebounced: jest.fn(),
    substituteParams: (s) => s,
}));

jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    ensureImageFormatSupported: jest.fn(async (f) => f),
    getBase64Async: jest.fn(async () => ''),
    getFileExtension: jest.fn(() => 'png'),
    isTrueBoolean: (v) => v === true || v === 'true',
    saveBase64AsFile: jest.fn(async () => ''),
}));

jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettings,
    getContext: () => ({ chat: [], translate: (s) => s }),
    renderExtensionTemplateAsync: async () => settingsHtml,
}));

jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    oai_settings: oaiSettings,
    POLLINATIONS_ENDPOINT: { ANONYMOUS: 'anonymous', AUTHENTICATED: 'authenticated' },
}));

jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: {},
    secret_state: {},
}));

jest.unstable_mockModule('../../public/scripts/extensions/shared.js', () => ({
    getMultimodalCaption: jest.fn(),
}));

jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    textgen_types: {},
    textgenerationwebui_settings: { server_urls: {} },
}));

jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({
    getMessageTimeStamp: () => 'now',
}));

jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandParser.js', () => ({
    SlashCommandParser: { addCommandObject: jest.fn() },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommand.js', () => ({
    SlashCommand: { fromProps: (p) => p },
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandArgument.js', () => ({
    ARGUMENT_TYPE: { STRING: 'string', BOOLEAN: 'boolean', NUMBER: 'number' },
    SlashCommandArgument: class {},
    SlashCommandNamedArgument: Object.assign(class {}, { fromProps: (p) => p }),
}));
jest.unstable_mockModule('../../public/scripts/slash-commands/SlashCommandCommonEnumsProvider.js', () => ({
    commonEnumProviders: { messages: () => () => [], messageMedia: () => () => [] },
}));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: jest.fn(),
    Popup: { show: { input: jest.fn() } },
    POPUP_TYPE: { INPUT: 3 },
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => Array.isArray(strings) ? strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), '') : String(strings),
}));

let captionInit;
let fetchMock;

beforeAll(async () => {
    ({ init: captionInit } = await import('../../public/scripts/extensions/caption/index.js'));
});

beforeEach(() => {
    document.body.innerHTML = `
        <div id="caption_container"></div>
        <div id="caption_wand_container"></div>
        <div id="form_sheld"></div>
    `;
    extensionSettings.caption.source = 'multimodal';
    extensionSettings.caption.multimodal_api = 'mistral';
    extensionSettings.caption.multimodal_model = '';
    extensionSettings.caption.allow_reverse_proxy = true;
    extensionSettings.connectionManager.selectedProfile = null;
    extensionSettings.connectionManager.profiles = [];
    oaiSettings.chat_completion_source = 'mistralai';
    oaiSettings.reverse_proxy = '';
    oaiSettings.proxy_password = '';
    oaiSettings.base_url = '';

    fetchMock = jest.fn(async (url) => {
        if (String(url).endsWith('/mistral')) {
            return { ok: true, status: 200, json: async () => ['pixtral-custom-1'] };
        }
        if (String(url).endsWith('/xai')) {
            return { ok: true, status: 200, json: async () => ['grok-vision-custom-1'] };
        }
        if (String(url).endsWith('/moonshot')) {
            return { ok: true, status: 200, json: async () => ['kimi-vision-custom-1'] };
        }
        return { ok: true, status: 200, json: async () => [] };
    });
    globalThis.fetch = fetchMock;
});

afterEach(() => {
    window.jQuery(document).off('click', '.mes_img_caption');
    document.body.innerHTML = '';
});

describe('Caption multimodal model list endpoint parameters', () => {
    test('forwards base_url + secret_id or reverse_proxy + proxy_password for mistral, xai, and moonshot model lists', async () => {
        // 1. Mistral with base_url + active matching connection profile secret_id
        oaiSettings.chat_completion_source = 'mistralai';
        oaiSettings.base_url = 'https://mistral-gw.example/v1';
        oaiSettings.proxy_password = 'stale-proxy-password';
        extensionSettings.connectionManager.selectedProfile = 'prof-mistral';
        extensionSettings.connectionManager.profiles = [
            { id: 'prof-mistral', mode: 'cc', name: 'Mistral GW', api: 'mistral', 'secret-id': 'sec-mistral-2' },
        ];

        await captionInit();

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/multimodal-models/mistral',
            expect.objectContaining({ method: 'POST' }),
        );
        const mistralBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(mistralBody).toEqual({
            base_url: 'https://mistral-gw.example/v1',
            secret_id: 'sec-mistral-2',
        });
        expect(
            Array.from(document.querySelectorAll('#caption_multimodal_model option[data-type="mistral"]'))
                .map(o => o.value),
        ).toEqual(['pixtral-custom-1']);

        // 2. Switch to xAI with reverse_proxy -> forwards reverse_proxy + proxy_password, omits base_url and secret_id
        fetchMock.mockClear();
        oaiSettings.chat_completion_source = 'xai';
        oaiSettings.reverse_proxy = 'https://xai-proxy.example/v1';
        oaiSettings.proxy_password = 'xai-proxy-secret';
        oaiSettings.base_url = 'https://ignored-base.example/v1';
        extensionSettings.connectionManager.selectedProfile = 'prof-xai';
        extensionSettings.connectionManager.profiles = [
            { id: 'prof-xai', mode: 'cc', name: 'xAI Main', api: 'xai', 'secret-id': 'sec-xai-should-not-leak' },
        ];

        window.jQuery('#caption_multimodal_api').val('xai').trigger('change');
        await new Promise((r) => setTimeout(r, 0));

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/multimodal-models/xai',
            expect.objectContaining({ method: 'POST' }),
        );
        const xaiBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(xaiBody).toEqual({
            reverse_proxy: 'https://xai-proxy.example/v1',
            proxy_password: 'xai-proxy-secret',
        });
        expect(
            Array.from(document.querySelectorAll('#caption_multimodal_model option[data-type="xai"]'))
                .map(o => o.value),
        ).toEqual(['grok-vision-custom-1']);

        // 3. Switch to Moonshot with allow_reverse_proxy unchecked -> omits proxy/base_url, forwards matching secret_id
        fetchMock.mockClear();
        oaiSettings.chat_completion_source = 'moonshot';
        extensionSettings.caption.allow_reverse_proxy = false;
        extensionSettings.connectionManager.selectedProfile = 'prof-moon';
        extensionSettings.connectionManager.profiles = [
            { id: 'prof-moon', mode: 'cc', name: 'Moonshot Main', api: 'moonshot', 'secret-id': 'sec-moon-9' },
        ];

        window.jQuery('#caption_multimodal_api').val('moonshot').trigger('change');
        await new Promise((r) => setTimeout(r, 0));

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/multimodal-models/moonshot',
            expect.objectContaining({ method: 'POST' }),
        );
        const moonBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(moonBody).toEqual({
            secret_id: 'sec-moon-9',
        });
        expect(
            Array.from(document.querySelectorAll('#caption_multimodal_model option[data-type="moonshot"]'))
                .map(o => o.value),
        ).toEqual(['kimi-vision-custom-1']);
    });

    test('never leaks foreign main-chat base_url, reverse_proxy, proxy_password, or secret_id when probing mistral/xai/moonshot models', async () => {
        oaiSettings.chat_completion_source = 'openai';
        oaiSettings.reverse_proxy = 'https://openai-proxy.example/v1';
        oaiSettings.proxy_password = 'openai-proxy-secret';
        oaiSettings.base_url = 'https://openai-base.example/v1';
        extensionSettings.connectionManager.selectedProfile = 'prof-oai';
        extensionSettings.connectionManager.profiles = [
            { id: 'prof-oai', mode: 'cc', name: 'OpenAI Main', api: 'openai', 'secret-id': 'sec-oai-99' },
        ];

        await captionInit();

        expect(fetchMock).toHaveBeenCalledWith(
            '/api/backends/chat-completions/multimodal-models/mistral',
            expect.objectContaining({ method: 'POST' }),
        );
        expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toEqual({});

        for (const targetApi of ['xai', 'moonshot']) {
            fetchMock.mockClear();
            window.jQuery('#caption_multimodal_api').val(targetApi).trigger('change');
            await new Promise((r) => setTimeout(r, 0));
            expect(fetchMock).toHaveBeenCalledWith(
                `/api/backends/chat-completions/multimodal-models/${targetApi}`,
                expect.objectContaining({ method: 'POST' }),
            );
            expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toEqual({});
        }
    });

    test('sets strict_secret_id only for active keyless custom profiles and does not send custom endpoint params to non-consuming routes', async () => {
        // 1. Manual global base_url without an active keyless profile must NOT emit strict_secret_id: true
        oaiSettings.chat_completion_source = 'mistralai';
        oaiSettings.base_url = 'https://manual-mistral-gw.example/v1';
        extensionSettings.connectionManager.selectedProfile = null;
        extensionSettings.connectionManager.profiles = [];

        await captionInit();
        expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toEqual({
            base_url: 'https://manual-mistral-gw.example/v1',
        });

        // 2. Active keyless custom-endpoint profile MUST emit strict_secret_id: true
        fetchMock.mockClear();
        extensionSettings.connectionManager.selectedProfile = 'prof-mistral-keyless';
        extensionSettings.connectionManager.profiles = [
            {
                id: 'prof-mistral-keyless',
                mode: 'cc',
                name: 'Keyless Mistral GW',
                api: 'mistralai',
                'base-url': 'https://manual-mistral-gw.example/v1',
                'secret-id': '',
            },
        ];
        window.jQuery('#caption_refresh_models').trigger('click');
        await new Promise((r) => setTimeout(r, 0));
        expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toEqual({
            base_url: 'https://manual-mistral-gw.example/v1',
            strict_secret_id: true,
        });

        // 3. Routes that ignore custom endpoint params (e.g. openrouter, aimlapi) receive {}
        fetchMock.mockClear();
        oaiSettings.chat_completion_source = 'openrouter';
        oaiSettings.reverse_proxy = 'https://or-proxy.example/v1';
        oaiSettings.proxy_password = 'or-proxy-secret-must-not-be-sent';
        window.jQuery('#caption_multimodal_api').val('openrouter').trigger('change');
        await new Promise((r) => setTimeout(r, 0));
        expect(fetchMock).toHaveBeenCalledWith(
            '/api/openrouter/models/multimodal',
            expect.objectContaining({ method: 'POST', body: '{}' }),
        );

        // 4. Secret-only routes (chutes, workers_ai) forward matching secret_id without reverse_proxy/proxy_password/base_url
        fetchMock.mockClear();
        oaiSettings.chat_completion_source = 'chutes';
        oaiSettings.reverse_proxy = 'https://chutes-proxy.example/v1';
        oaiSettings.proxy_password = 'chutes-proxy-secret';
        oaiSettings.base_url = 'https://chutes-base.example/v1';
        extensionSettings.connectionManager.selectedProfile = 'prof-chutes';
        extensionSettings.connectionManager.profiles = [
            { id: 'prof-chutes', mode: 'cc', name: 'Chutes Keyed', api: 'chutes', 'secret-id': 'sec-chutes-7' },
        ];
        window.jQuery('#caption_multimodal_api').val('chutes').trigger('change');
        await new Promise((r) => setTimeout(r, 0));
        expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toEqual({
            secret_id: 'sec-chutes-7',
        });
    });
});
