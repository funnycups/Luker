// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';

const settings = {
    disabledExtensions: [],
    connectionManager: { profiles: [] },
};
const proxies = [];
const processRequestMock = jest.fn(async () => ({ content: 'ok' }));

jest.unstable_mockModule('../../public/script.js', () => ({
    CONNECT_API_MAP: {
        openai: { selected: 'openai', source: 'openai' },
        makersuite: { selected: 'openai', source: 'makersuite' },
        custom: { selected: 'openai', source: 'custom' },
    },
    createModelIcon: () => '',
    getRequestHeaders: () => ({}),
    substituteParams: (s) => s,
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: settings,
    openThirdPartyExtensionMenu: () => {},
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    oai_settings: {
        function_calling_plain_text: true,
        custom_prompt_post_processing: 'strict',
        base_url: 'https://main-bleed.example/v1',
        reverse_proxy: 'https://main-proxy.example',
        proxy_password: 'main-secret-password',
        custom_include_body: 'reasoning_effort: high',
    },
    proxies,
    ZAI_ENDPOINT: 'https://api.z.ai/api/paas/v4',
    POLLINATIONS_ENDPOINT: 'https://gen.pollinations.ai/text',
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

describe('ConnectionManagerRequestService cc profile isolation', () => {
    beforeEach(() => {
        processRequestMock.mockClear();
        settings.connectionManager.profiles = [];
        proxies.splice(0, proxies.length);
        globalThis.Luker = {
            getContext: () => ({
                CONNECT_API_MAP: {
                    openai: { selected: 'openai', source: 'openai' },
                    makersuite: { selected: 'openai', source: 'makersuite' },
                    custom: { selected: 'openai', source: 'custom' },
                },
                extensionSettings: settings,
                ChatCompletionService: { processRequest: processRequestMock },
            }),
        };
    });

    test('sendRequest explicitly passes canonical safe cc defaults for minimal profiles so oai_settings never bleed through', async () => {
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
        const [payload] = processRequestMock.mock.calls[0];
        expect(payload).toMatchObject({
            chat_completion_source: 'makersuite',
            model: 'gemini-2.5-flash',
            base_url: '',
            reverse_proxy: '',
            proxy_password: '',
            custom_prompt_post_processing: '',
            function_calling_plain_text: false,
            function_calling_plain_text_error_retry: false,
            function_calling_plain_text_error_retry_max_attempts: 3,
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
    });

    test('sendRequest forwards explicit per-profile cc knobs when declared on profile', async () => {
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
                'custom-include-body': 'top_k: 40',
            },
        ];

        await ConnectionManagerRequestService.sendRequest('custom-pt', 'hello', 512, {
            stream: false,
            includePreset: false,
            includeInstruct: false,
        });

        expect(processRequestMock).toHaveBeenCalledTimes(1);
        const [payload] = processRequestMock.mock.calls[0];
        expect(payload).toMatchObject({
            chat_completion_source: 'custom',
            custom_url: 'https://relay.example/v1',
            custom_prompt_post_processing: 'merge',
            function_calling_plain_text: true,
            function_calling_plain_text_error_retry: true,
            function_calling_plain_text_error_retry_max_attempts: 6,
            gemini_enable_history_cache: true,
            gemini_cache_keep_recent_turns: 4,
            custom_include_body: 'top_k: 40',
        });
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
});
