// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { isOpenAIConnectionPresetField, settingsToUpdate } from '../../public/scripts/lib/openai-preset-fields.js';
import { CC_COMMANDS, normalizeConnectionProfile } from '../../public/scripts/extensions/connection-manager/profile-normalization.js';
import * as registry from '../../public/scripts/lib/connection-field-registry.js';

const extensionSettings = { connectionManager: { profiles: [] } };

jest.unstable_mockModule('../../public/script.js', () => ({
    CONNECT_API_MAP: {},
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: extensionSettings,
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    proxies: [],
}));
jest.unstable_mockModule('../../public/scripts/custom-providers.js', () => ({
    getProfileCustomConnection: () => null,
}));

const { resolveChatCompletionRequestProfile } = await import(
    '../../public/scripts/extensions/connection-manager/profile-resolver.js'
);

const ISOLATED_PROVIDER_PROFILE_KEYS = [
    'vertexai-auth-mode',
    'responses-auth',
    'vertexai-express-project-id',
    'azure-base-url',
    'azure-deployment-name',
    'azure-api-version',
    'workers-ai-account-id',
    'nanogpt-provider',
    'nanogpt-payg-override',
];

describe('unified connection field registry and profile resolution (1.2)', () => {
    beforeEach(() => {
        extensionSettings.connectionManager = { profiles: [] };
    });

    test('settingsToUpdate covers openai_responses_model and all provider connection fields as connection fields', () => {
        expect(settingsToUpdate).toHaveProperty('openai_responses_model');
        expect(isOpenAIConnectionPresetField('openai_responses_model')).toBe(true);

        for (const key of [
            'vertexai_auth_mode',
            'responses_auth',
            'vertexai_express_project_id',
            'azure_base_url',
            'azure_deployment_name',
            'azure_api_version',
            'workers_ai_account_id',
            'nanogpt_provider',
            'nanogpt_payg_override',
            'minimax_model',
            'workers_ai_model',
            'siliconflow_endpoint',
            'minimax_endpoint',
            'pollinations_endpoint',
            'responses_url',
            'custom_url',
            'zai_endpoint',
            'vertexai_region',
        ]) {
            expect(isOpenAIConnectionPresetField(key)).toBe(true);
        }
    });

    test('CC_COMMANDS includes all provider connection fields and places auth-mode selectors before secret-id', () => {
        for (const key of ISOLATED_PROVIDER_PROFILE_KEYS) {
            expect(CC_COMMANDS).toContain(key);
        }
        expect(CC_COMMANDS.indexOf('vertexai-auth-mode')).toBeLessThan(CC_COMMANDS.indexOf('secret-id'));
        expect(CC_COMMANDS.indexOf('responses-auth')).toBeLessThan(CC_COMMANDS.indexOf('secret-id'));
    });

    test('normalizeConnectionProfile preserves vertexai and workers-ai connection fields on cc profiles', () => {
        const vertexProfile = {
            id: 'cc-vertex',
            name: 'Vertex Full',
            mode: 'cc',
            api: 'vertexai',
            model: 'gemini-2.5-pro',
            'api-url': 'europe-west4',
            'vertexai-auth-mode': 'full',
            'vertexai-express-project-id': 'proj-123',
        };
        normalizeConnectionProfile(vertexProfile);
        expect(vertexProfile['vertexai-auth-mode']).toBe('full');
        expect(vertexProfile['vertexai-express-project-id']).toBe('proj-123');

        const workersProfile = {
            id: 'cc-workers',
            name: 'Workers AI',
            mode: 'cc',
            api: 'workers_ai',
            model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            'workers-ai-account-id': 'cf-acct-9',
        };
        normalizeConnectionProfile(workersProfile);
        expect(workersProfile['workers-ai-account-id']).toBe('cf-acct-9');
    });

    test('profile-resolver maps minimax, workers_ai, siliconflow, pollinations, azure, vertexai, and nanogpt fields', () => {
        extensionSettings.connectionManager.profiles = [
            {
                name: 'MiniMax CN',
                mode: 'cc',
                api: 'minimax',
                model: 'MiniMax-M2.7',
                'api-url': 'cn',
            },
            {
                name: 'Workers Account',
                mode: 'cc',
                api: 'workers_ai',
                model: '@cf/qwen/qwen2.5-coder',
                'workers-ai-account-id': 'acct-42',
            },
            {
                name: 'SiliconFlow CN',
                mode: 'cc',
                api: 'siliconflow',
                model: 'Qwen/Qwen3-32B',
                'api-url': 'cn',
            },
            {
                name: 'Pollinations Anon',
                mode: 'cc',
                api: 'pollinations',
                model: 'openai',
                'api-url': 'anonymous',
            },
            {
                name: 'Azure Prod',
                mode: 'cc',
                api: 'azure_openai',
                model: 'gpt-4.1',
                'azure-base-url': 'https://my-azure.openai.azure.com',
                'azure-deployment-name': 'dep-prod',
                'azure-api-version': '2025-01-01-preview',
            },
            {
                name: 'Vertex Express',
                mode: 'cc',
                api: 'vertexai',
                model: 'gemini-2.5-pro',
                'api-url': 'asia-northeast1',
                'vertexai-auth-mode': 'express',
                'vertexai-express-project-id': 'vertex-proj-7',
            },
            {
                name: 'NanoGPT Custom',
                mode: 'cc',
                api: 'nanogpt',
                model: 'gpt-5',
                'nanogpt-provider': 'openai',
                'nanogpt-payg-override': 'true',
            },
        ];

        expect(resolveChatCompletionRequestProfile({ profileName: 'MiniMax CN' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'minimax',
            minimax_model: 'MiniMax-M2.7',
            minimax_endpoint: 'cn',
        });

        expect(resolveChatCompletionRequestProfile({ profileName: 'Workers Account' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'workers_ai',
            workers_ai_model: '@cf/qwen/qwen2.5-coder',
            workers_ai_account_id: 'acct-42',
        });

        expect(resolveChatCompletionRequestProfile({ profileName: 'SiliconFlow CN' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'siliconflow',
            siliconflow_model: 'Qwen/Qwen3-32B',
            siliconflow_endpoint: 'cn',
        });

        expect(resolveChatCompletionRequestProfile({ profileName: 'Pollinations Anon' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'pollinations',
            pollinations_model: 'openai',
            pollinations_endpoint: 'anonymous',
        });

        expect(resolveChatCompletionRequestProfile({ profileName: 'Azure Prod' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'azure_openai',
            azure_openai_model: 'gpt-4.1',
            azure_base_url: 'https://my-azure.openai.azure.com',
            azure_deployment_name: 'dep-prod',
            azure_api_version: '2025-01-01-preview',
        });

        expect(resolveChatCompletionRequestProfile({ profileName: 'Vertex Express' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'vertexai',
            vertexai_model: 'gemini-2.5-pro',
            vertexai_region: 'asia-northeast1',
            vertexai_auth_mode: 'express',
            vertexai_express_project_id: 'vertex-proj-7',
        });

        expect(resolveChatCompletionRequestProfile({ profileName: 'NanoGPT Custom' }).apiSettingsOverride).toMatchObject({
            chat_completion_source: 'nanogpt',
            nanogpt_model: 'gpt-5',
            nanogpt_provider: 'openai',
            nanogpt_payg_override: true,
        });
    });

    test('official openai_responses profile without api-url resets responses_url and all other provider URLs/fields to canonical defaults', () => {
        extensionSettings.connectionManager.profiles = [
            {
                name: 'Official Responses',
                mode: 'cc',
                api: 'openai_responses',
                model: 'gpt-5',
                'secret-id': 'sec-official-responses',
            },
        ];

        const { apiSettingsOverride } = resolveChatCompletionRequestProfile({
            profileName: 'Official Responses',
            defaultSource: 'openai_responses',
        });

        expect(apiSettingsOverride).toMatchObject({
            chat_completion_source: 'openai_responses',
            openai_responses_model: 'gpt-5',
            responses_url: '',
            custom_url: '',
            zai_endpoint: 'common',
            vertexai_region: 'us-central1',
            siliconflow_endpoint: 'global',
            minimax_endpoint: 'global',
            pollinations_endpoint: 'authenticated',
            vertexai_auth_mode: 'express',
            vertexai_express_project_id: '',
            azure_base_url: '',
            azure_deployment_name: '',
            azure_api_version: '2024-02-15-preview',
            workers_ai_account_id: '',
            nanogpt_provider: '',
            nanogpt_payg_override: false,
            secret_id: 'sec-official-responses',
        });
    });

    test('resolveChatCompletionRequestProfile distinguishes missing profiles from non-cc mode profiles', () => {
        extensionSettings.connectionManager.profiles = [
            {
                name: 'Local Ooba TC',
                mode: 'tc',
                api: 'ooba',
                model: 'llama-3',
            },
            {
                name: 'Embed Only',
                mode: 'embed',
                source: 'openai',
                model: 'text-embedding-3-small',
            },
        ];

        const missing = resolveChatCompletionRequestProfile({ profileName: 'Ghost Profile' });
        expect(missing.profile).toBeNull();
        expect(missing.apiSettingsOverride).toBeNull();
        expect(missing.notFoundReason).toBe('not_found');
        expect(missing.matchedMode).toBe('');

        const tcMatch = resolveChatCompletionRequestProfile({ profileName: 'Local Ooba TC' });
        expect(tcMatch.profile).toBeNull();
        expect(tcMatch.apiSettingsOverride).toBeNull();
        expect(tcMatch.notFoundReason).toBe('unsupported_mode');
        expect(tcMatch.matchedMode).toBe('tc');

        const embedMatch = resolveChatCompletionRequestProfile({ profileName: 'Embed Only' });
        expect(embedMatch.profile).toBeNull();
        expect(embedMatch.apiSettingsOverride).toBeNull();
        expect(embedMatch.notFoundReason).toBe('unsupported_mode');
        expect(embedMatch.matchedMode).toBe('embed');

        const empty = resolveChatCompletionRequestProfile({ profileName: '' });
        expect(empty.profile).toBeNull();
        expect(empty.notFoundReason).toBeNull();
        expect(empty.matchedMode).toBe('');
    });

    test('canonical registry maps every model field to an OpenAI connection preset field and provides valid override resolvers', () => {
        const allSources = Object.keys(registry.CHAT_SOURCE_MODEL_FIELDS);
        expect(Object.keys(registry.CHAT_SOURCE_MODEL_CONTROL_IDS).sort()).toEqual([...allSources].sort());
        expect(registry.CHAT_SOURCE_MODEL_CONTROL_IDS.azure_openai).toBe('azure_openai_model');

        for (const source of allSources) {
            const modelKey = registry.CHAT_SOURCE_MODEL_FIELDS[source];
            expect(typeof modelKey).toBe('string');
            expect(modelKey.length).toBeGreaterThan(0);
            expect(isOpenAIConnectionPresetField(modelKey)).toBe(true);

            const controlId = registry.CHAT_SOURCE_MODEL_CONTROL_IDS[source];
            expect(typeof controlId).toBe('string');
            expect(controlId.length).toBeGreaterThan(0);

            const urlOverrides = registry.resolveApiUrlSettingsOverrides(source, '');
            expect(urlOverrides).toEqual(expect.any(Object));
            const providerOverrides = registry.resolveProviderConnectionSettingsOverrides({});
            expect(providerOverrides).toEqual(expect.objectContaining({
                vertexai_auth_mode: 'express',
                azure_api_version: '2024-02-15-preview',
                nanogpt_payg_override: false,
            }));
        }
    });
});
