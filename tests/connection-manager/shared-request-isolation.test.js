// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

const settings = {
    disabledExtensions: [],
    connectionManager: { profiles: [] },
};
const proxies = [];
const processRequestMock = jest.fn(async () => ({ content: 'ok' }));
const substituteParamsMock = jest.fn((value) => String(value ?? '').replace(/\{\{user\}\}/g, 'Alice'));

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    CONNECT_API_MAP: {
        openai: { selected: 'openai', source: 'openai' },
        makersuite: { selected: 'openai', source: 'makersuite' },
        custom: { selected: 'openai', source: 'custom' },
        openai_responses: { selected: 'openai', source: 'openai_responses' },
    },
    createModelIcon: () => '',
    event_types: {},
    eventSource: { on: () => {}, emit: async () => {} },
    extension_prompt_types: {},
    extension_prompt_roles: {},
    getRequestHeaders: () => ({}),
    substituteParams: substituteParamsMock,
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: settings,
    openThirdPartyExtensionMenu: () => {},
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
    translate: (text) => text,
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    oai_settings: {
        preset_settings_openai: 'ActiveChatPreset',
        function_calling_plain_text: true,
        custom_prompt_post_processing: 'strict',
        base_url: 'https://main-bleed.example/v1',
        reverse_proxy: 'https://main-proxy.example',
        proxy_password: 'main-secret-password',
        custom_include_body: 'reasoning_effort: high',
    },
    proxies,
    isCustomConnectionTransition: () => false,
    ZAI_ENDPOINT: { COMMON: 'common', CODING: 'coding' },
    POLLINATIONS_ENDPOINT: { AUTHENTICATED: 'authenticated', ANONYMOUS: 'anonymous' },
}));
jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => null,
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: { MAKERSUITE: 'api_key_makersuite', CUSTOM: 'api_key_custom' },
    secret_state: { api_key_makersuite: true, api_key_custom: true },
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    textgen_types: {},
    textgenerationwebui_settings: {},
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: async () => 1,
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    createThumbnail: async (s) => s,
    isValidUrl: () => true,
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/request-throttler.js', () => ({
    acquire: async () => {},
}));

const { ConnectionManagerRequestService } = await import('../../public/scripts/extensions/shared.js');

describe('ConnectionManagerRequestService cc profile isolation and unified transport (1.4)', () => {
    beforeEach(() => {
        processRequestMock.mockReset();
        processRequestMock.mockResolvedValue({ content: 'ok' });
        substituteParamsMock.mockClear();
        settings.connectionManager.profiles = [];
        proxies.splice(0, proxies.length);
        globalThis.Luker = {
            getContext: () => ({
                CONNECT_API_MAP: {
                    openai: { selected: 'openai', source: 'openai' },
                    makersuite: { selected: 'openai', source: 'makersuite' },
                    custom: { selected: 'openai', source: 'custom' },
                    openai_responses: { selected: 'openai', source: 'openai_responses' },
                },
                extensionSettings: settings,
                ChatCompletionService: { processRequest: processRequestMock },
            }),
        };
    });

    test('sendRequest explicitly passes canonical safe cc defaults for minimal profiles without dead function_calling_plain_text* wire fields', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'aux-minimal',
                name: 'Aux Minimal',
                mode: 'cc',
                api: 'makersuite',
                model: 'gemini-2.5-flash',
            },
        ];

        await ConnectionManagerRequestService.sendRequest('aux-minimal', 'hello', 512, {
            stream: false,
            includePreset: false,
            includeInstruct: false,
        });

        expect(processRequestMock).toHaveBeenCalledTimes(1);
        const [payload, options] = processRequestMock.mock.calls[0];
        expect(payload).toMatchObject({
            chat_completion_source: 'makersuite',
            model: 'gemini-2.5-flash',
            base_url: '',
            reverse_proxy: '',
            proxy_password: '',
            custom_prompt_post_processing: '',
            claude_enable_system_prompt_cache: false,
            claude_extended_ttl: false,
            claude_caching_at_depth: -1,
            gemini_enable_system_prompt_cache: false,
            gemini_enable_history_cache: false,
            gemini_cache_keep_recent_turns: 2,
            provider: [],
            quantizations: [],
            allow_fallbacks: true,
            use_fallback: false,
            middleout: 'on',
            custom_include_body: '',
            custom_exclude_body: '',
            custom_include_headers: '',
        });
        expect(payload).not.toHaveProperty('function_calling_plain_text');
        expect(payload).not.toHaveProperty('function_calling_plain_text_error_retry');
        expect(payload).not.toHaveProperty('function_calling_plain_text_error_retry_max_attempts');
        expect(payload).not.toHaveProperty('luker_plain_text_tools');
        expect(payload).not.toHaveProperty('additional_parameters');
        expect(options.presetName).toBeUndefined();
    });

    test('sendRequest maps legacy custom-include-* onto additional_parameters for non-custom profiles and omits empty additional_parameters even when field is empty string', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'legacy-gemini-params',
                name: 'Legacy Gemini Params',
                mode: 'cc',
                api: 'makersuite',
                model: 'gemini-2.5-flash',
                'additional-parameters': '',
                'custom-include-body': 'caller: {{user}}',
                'custom-exclude-body': '- {{user}}_drop',
                'custom-include-headers': 'X-Caller: {{user}}',
            },
            {
                id: 'empty-with-blank-field',
                name: 'Empty Blank Field',
                mode: 'cc',
                api: 'openai',
                model: 'gpt-5',
                'additional-parameters': '',
                'custom-include-body': '',
                'custom-exclude-body': '',
                'custom-include-headers': '',
            },
        ];

        await ConnectionManagerRequestService.sendRequest('legacy-gemini-params', 'hello', 256, {
            stream: false,
            includePreset: false,
            includeInstruct: false,
        });
        expect(processRequestMock.mock.calls[0][0].additional_parameters).toEqual({
            include_body: 'caller: Alice',
            exclude_body: '- Alice_drop',
            include_headers: 'X-Caller: Alice',
        });

        await ConnectionManagerRequestService.sendRequest('empty-with-blank-field', 'hello', 256, {
            stream: false,
            includePreset: false,
            includeInstruct: false,
        }, {
            custom_include_headers: 'Authorization: Bearer sk-override',
        });
        const emptyPayload = processRequestMock.mock.calls[1][0];
        expect(emptyPayload).not.toHaveProperty('additional_parameters');
        expect(emptyPayload.custom_include_headers).toBe('Authorization: Bearer sk-override');
    });

    test('sendRequest builds luker_plain_text_tools instead of dead fields when plain-text tool calling is enabled with tools, and substitutes macros in custom params', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'custom-pt',
                name: 'Custom Plain Text',
                mode: 'cc',
                api: 'custom',
                'api-url': 'https://relay.example/v1',
                model: 'my-model',
                'prompt-post-processing': 'merge',
                'function-calling-plain-text': 'true',
                'function-calling-plain-text-error-retry': 'true',
                'function-calling-plain-text-error-retry-max-attempts': '6',
                'gemini-enable-history-cache': 'true',
                'gemini-cache-keep-recent-turns': '4',
                'custom-include-body': 'caller: {{user}}',
                'custom-exclude-body': '- {{user}}_ignored',
                'custom-include-headers': 'X-User: {{user}}',
            },
        ];

        const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
        await ConnectionManagerRequestService.sendRequest('custom-pt', 'hello', 512, {
            stream: false,
            includePreset: true,
            includeInstruct: false,
        }, {
            tools,
            tool_choice: { type: 'function', function: { name: 'lookup' } },
        });

        expect(processRequestMock).toHaveBeenCalledTimes(1);
        const [payload, options] = processRequestMock.mock.calls[0];
        expect(payload).toMatchObject({
            chat_completion_source: 'custom',
            custom_url: 'https://relay.example/v1',
            custom_prompt_post_processing: 'merge',
            gemini_enable_history_cache: true,
            gemini_cache_keep_recent_turns: 4,
            custom_include_body: 'caller: Alice',
            custom_exclude_body: '- Alice_ignored',
            custom_include_headers: 'X-User: Alice',
            luker_plain_text_tools: {
                mode: 'prompt_xml',
                tools,
                toolChoice: { type: 'function', function: { name: 'lookup' } },
                protocolStyle: 'json_schema',
                requiredFunctionName: 'lookup',
                retry: {
                    enabled: true,
                    maxAttempts: 6,
                },
            },
        });
        expect(payload).not.toHaveProperty('tools');
        expect(payload).not.toHaveProperty('tool_choice');
        expect(payload).not.toHaveProperty('function_calling_plain_text');
        expect(payload).not.toHaveProperty('function_calling_plain_text_error_retry');
        expect(payload).not.toHaveProperty('function_calling_plain_text_error_retry_max_attempts');
        // includePreset: true uses active chat preset (not stripped profile.preset)
        expect(options.presetName).toBe('ActiveChatPreset');
    });

    test('sendRequest retries retriable HTTP failures via withProfileRetry and respects AbortSignal', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'retry-profile',
                name: 'Retry Profile',
                mode: 'cc',
                api: 'openai',
                model: 'gpt-5',
                'max-request-retries': 2,
                'retry-status-whitelist': '503',
            },
        ];

        let attempts = 0;
        processRequestMock.mockImplementation(async () => {
            attempts += 1;
            if (attempts === 1) {
                const err = new Error('HTTP 503');
                err.status = 503;
                err.retryAfter = '0';
                throw err;
            }
            return { content: 'recovered' };
        });

        const res = await ConnectionManagerRequestService.sendRequest('retry-profile', 'hello', 128, {
            stream: false,
            includePreset: false,
        });
        expect(res).toEqual({ content: 'recovered' });
        expect(attempts).toBe(2);

        // Non-whitelisted 400 fails immediately without retrying
        processRequestMock.mockReset();
        let badAttempts = 0;
        processRequestMock.mockImplementation(async () => {
            badAttempts += 1;
            const err = new Error('Bad Request');
            err.status = 400;
            throw err;
        });
        await expect(ConnectionManagerRequestService.sendRequest('retry-profile', 'hello', 128, {
            stream: false,
            includePreset: false,
        })).rejects.toThrow();
        expect(badAttempts).toBe(1);

        // Aborted signal short-circuits without sending
        processRequestMock.mockReset();
        const controller = new AbortController();
        controller.abort();
        await expect(ConnectionManagerRequestService.sendRequest('retry-profile', 'hello', 128, {
            stream: false,
            includePreset: false,
            signal: controller.signal,
        })).rejects.toThrow();
        expect(processRequestMock).not.toHaveBeenCalled();
    });

    test('sendRequest preserves inline proxy-url and proxy-password when profile.proxy is the None sentinel', async () => {
        proxies.push({ name: 'None', url: '', password: '' });
        settings.connectionManager.profiles = [
            {
                id: 'inline-none-proxy',
                name: 'Inline None Proxy',
                mode: 'cc',
                api: 'openai',
                model: 'gpt-4o',
                proxy: 'None',
                'proxy-url': 'https://inline-proxy.example/v1',
                'proxy-password': 'inline-proxy-secret',
            },
        ];

        await ConnectionManagerRequestService.sendRequest('inline-none-proxy', 'hello', 512, {
            stream: false,
            includePreset: false,
            includeInstruct: false,
        });

        expect(processRequestMock).toHaveBeenCalledTimes(1);
        const [payload] = processRequestMock.mock.calls[0];
        expect(payload.reverse_proxy).toBe('https://inline-proxy.example/v1');
        expect(payload.proxy_password).toBe('inline-proxy-secret');
    });

    test('sendRequest attaches strict_secret_id: true on keyless custom-endpoint cc profiles without leaking global active secret', async () => {
        settings.connectionManager.profiles = [
            {
                id: 'keyless-cc-gw',
                name: 'Keyless CC Gateway',
                mode: 'cc',
                api: 'openai',
                model: 'local-qwen',
                'base-url': 'http://127.0.0.1:8080/v1',
            },
        ];

        await ConnectionManagerRequestService.sendRequest('keyless-cc-gw', 'hello', 256, {
            stream: false,
            includePreset: false,
            includeInstruct: false,
        });

        expect(processRequestMock).toHaveBeenCalledTimes(1);
        const [payload] = processRequestMock.mock.calls[0];
        expect(payload.base_url).toBe('http://127.0.0.1:8080/v1');
        expect(payload.strict_secret_id).toBe(true);
        expect(payload.secret_id).toBeUndefined();
    });
});
