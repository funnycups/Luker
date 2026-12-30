// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';
import { readProfilePlan } from '../../public/scripts/chatgpt-plan.js';
import { createCompletionServices } from '../../public/scripts/custom-request-core.js';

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
    chat_completion_sources: { OPENAI_RESPONSES: 'openai_responses' },
    getProfileChatGPTPlan: id => readProfilePlan('test-' + id, settings.connectionManager.profiles.find(p => p.id === id)),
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

    test('background Responses requests use the saved access mode and isolate credentials from plan requests', async () => {
        const { ChatCompletionService } = createCompletionServices({});
        const manual = {
            id: 'manual', name: 'Manual', mode: 'cc', api: 'openai_responses',
            model: 'manual-model', 'responses-auth': 'api_key',
            'secret-id': 'manual-secret', 'api-url': 'https://relay.invalid/v1',
            'custom-include-headers': 'Authorization: private',
        };
        settings.connectionManager.profiles = [
            manual,
            { ...manual, id: 'plan', name: 'Plan', 'responses-auth': 'chatgpt', model: 'plan-model' },
        ];
        await ConnectionManagerRequestService.sendRequest('plan', 'hello', 100, {}, { model: 'stale-model' });
        await ConnectionManagerRequestService.sendRequest('manual', 'hello', 100);
        const [plan, key] = processRequestMock.mock.calls.map(([payload]) => ChatCompletionService.createRequestData(payload));
        expect(plan).toMatchObject({ chat_completion_source: 'openai_responses', model: 'plan-model', responses_auth: 'chatgpt' });
        expect(JSON.stringify(plan)).not.toMatch(/manual-secret|relay\.invalid|Authorization/);
        expect(plan).not.toHaveProperty('additional_parameters');
        expect(key).not.toHaveProperty('responses_auth');
        expect(key).toMatchObject({ model: 'manual-model', secret_id: 'manual-secret', responses_url: 'https://relay.invalid/v1' });
    });

    test('preset overrides cannot restore manual credentials after the plan request is built', async () => {
        const { ChatCompletionService } = createCompletionServices({
            getOpenAISettings: () => ({ chat_completion_source: 'openai_responses' }),
            getOpenAISettingsToUpdate: () => ({}),
            createGenerationParameters: async () => ({ generate_data: { custom_include_headers: 'Authorization: manual' } }),
        });
        const plan = await ChatCompletionService.presetToGeneratePayload({}, {}, {
            chat_completion_source: 'openai_responses',
            responses_auth: 'chatgpt',
            model: 'plan-model',
            strict_secret_id: true,
            custom_include_headers: 'Authorization: manual',
            additional_parameters: { include_headers: 'X-Api-Key: manual' },
        });
        expect(plan).toMatchObject({ responses_auth: 'chatgpt', model: 'plan-model' });
        for (const key of ['additional_parameters', 'custom_include_headers', 'strict_secret_id']) {
            expect(plan).not.toHaveProperty(key);
        }
    });
});
