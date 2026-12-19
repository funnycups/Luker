// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect } from '@jest/globals';
import {
    buildConnectionProfileViewModel,
    buildSuggestedProfileName,
} from '../../public/scripts/extensions/connection-manager/profile-display.js';
import {
    CC_PROFILE_DEFAULTS,
    normalizeConnectionProfile,
} from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

describe('connection-manager profile display view model', () => {
    test('builds clean summary and filters out default values and foreign provider fields for Vertex AI', () => {
        const profile = {
            id: 'p-vertex',
            mode: 'cc',
            api: 'vertexai',
            'api-url': 'global',
            model: 'gemini-4-carbon',
            proxy: 'None',
            'stop-strings': '[]',
            'start-reply-with': '',
            'reasoning-template': 'DeepSeek',
            'function-calling-plain-text': 'false',
            'function-calling-plain-text-error-retry': 'true',
            'function-calling-plain-text-error-retry-max-attempts': '3',
            'custom-exclude-body': '- temperature\n- top_p\n- top_k',
            'secret-id': 'sec-vertex-1',
        };
        normalizeConnectionProfile(profile);

        const vm = buildConnectionProfileViewModel(profile, {
            mode: 'cc',
            chatSource: 'vertexai',
            secretLabel: 'Vertex SA ({\n  "type": "service_account",\n  "project_id": "winter-123"\n})',
        });

        expect(vm.summary).toEqual([
            { key: 'api', labelKey: 'API', value: 'Google Vertex AI' },
            { key: 'model', labelKey: 'Model', value: 'gemini-4-carbon', mono: true },
            { key: 'api-url', labelKey: 'Vertex AI Region', value: 'global', mono: false },
            { key: 'secret-id', labelKey: 'Secret', value: 'Vertex SA' },
        ]);

        expect(vm.details).toEqual([
            { key: 'reasoning-template', labelKey: 'Reasoning Template', value: 'DeepSeek' },
            {
                key: 'custom-exclude-body',
                labelKey: 'Exclude Body Parameters',
                value: '- temperature\n- top_p\n- top_k',
                multiline: true,
            },
        ]);
    });

    test('includes OpenRouter, Claude cache, and OpenRouter Gemini cache overrides only when active for OpenRouter', () => {
        const profile = {
            ...CC_PROFILE_DEFAULTS,
            mode: 'cc',
            api: 'openrouter',
            model: 'anthropic/claude-sonnet-4',
            'claude-enable-system-prompt-cache': 'true',
            'claude-extended-ttl': 'true',
            'claude-caching-at-depth': '2',
            'gemini-enable-system-prompt-cache': 'true',
            'gemini-enable-history-cache': 'true',
            'gemini-cache-keep-recent-turns': '4',
            'openrouter-providers': '["Anthropic","Google"]',
            'openrouter-quantizations': '["bf16"]',
            'openrouter-allow-fallbacks': 'false',
            'openrouter-use-fallback': 'true',
            'openrouter-middleout': 'off',
            'prompt-post-processing': 'semi',
        };

        const vm = buildConnectionProfileViewModel(profile, {
            mode: 'cc',
            chatSource: 'openrouter',
        });

        expect(vm.summary).toEqual([
            { key: 'api', labelKey: 'API', value: 'OpenRouter' },
            { key: 'model', labelKey: 'Model', value: 'anthropic/claude-sonnet-4', mono: true },
        ]);

        expect(vm.details).toEqual([
            {
                key: 'prompt-post-processing',
                labelKey: 'Prompt Post-Processing',
                valueKey: 'prompt_post_processing_semi',
                value: 'Semi-strict (alternating roles)',
            },
            { key: 'claude-enable-system-prompt-cache', labelKey: 'Claude system prompt cache', valueKey: 'Enabled', value: 'Enabled' },
            { key: 'claude-extended-ttl', labelKey: 'Claude 1h cache TTL', valueKey: 'Enabled', value: 'Enabled' },
            { key: 'claude-caching-at-depth', labelKey: 'Claude cache history depth', value: '2' },
            { key: 'gemini-enable-system-prompt-cache', labelKey: 'Gemini system prompt cache', valueKey: 'Enabled', value: 'Enabled' },
            { key: 'gemini-enable-history-cache', labelKey: 'Gemini history cache', valueKey: 'Enabled', value: 'Enabled' },
            { key: 'gemini-cache-keep-recent-turns', labelKey: 'Gemini uncached recent turns', value: '4' },
            { key: 'openrouter-providers', labelKey: 'Model Providers', value: 'Anthropic, Google' },
            { key: 'openrouter-quantizations', labelKey: 'Model Quantizations', value: 'bf16' },
            { key: 'openrouter-allow-fallbacks', labelKey: 'Allow fallback providers', valueKey: 'Disabled', value: 'Disabled' },
            { key: 'openrouter-use-fallback', labelKey: 'Allow fallback models', valueKey: 'Enabled', value: 'Enabled' },
            { key: 'openrouter-middleout', labelKey: 'Middle-out Transform', valueKey: 'Forbid', value: 'Forbid' },
        ]);
    });

    test('shows plain-text tool retry and reliability settings only when enabled', () => {
        const profile = {
            ...CC_PROFILE_DEFAULTS,
            mode: 'cc',
            api: 'custom',
            'api-url': 'https://example.invalid/v1',
            model: 'my-model',
            'custom-models': '["my-model","alt-model"]',
            'function-calling-plain-text': 'true',
            'function-calling-plain-text-error-retry': 'true',
            'function-calling-plain-text-error-retry-max-attempts': '5',
            'rpm-limit': 30,
            'max-request-retries': 2,
            'retry-status-whitelist': '429, 500-599',
            'request-timeout': 90,
            'network-proxy': 'http://127.0.0.1:7890',
            'auto-continue-on-truncated': true,
            'auto-continue-on-truncated-max-attempts': 4,
        };

        const vm = buildConnectionProfileViewModel(profile, {
            mode: 'cc',
            chatSource: 'custom',
        });

        expect(vm.summary).toEqual([
            {
                key: 'api',
                labelKey: 'API',
                valueKey: 'Custom (OpenAI-compatible)',
                value: 'Custom (OpenAI-compatible)',
            },
            { key: 'model', labelKey: 'Model', value: 'my-model', mono: true },
            { key: 'api-url', labelKey: 'Server URL', value: 'https://example.invalid/v1', mono: true },
        ]);

        expect(vm.details.map((r) => [r.key, r.value])).toEqual([
            ['custom-models', 'my-model, alt-model'],
            ['function-calling-plain-text', 'Enabled'],
            ['function-calling-plain-text-error-retry', 'Enabled'],
            ['function-calling-plain-text-error-retry-max-attempts', '5'],
            ['rpm-limit', '30'],
            ['max-request-retries', '2'],
            ['retry-status-whitelist', '429, 500-599'],
            ['request-timeout', '90s'],
            ['network-proxy', 'http://127.0.0.1:7890'],
            ['auto-continue-on-truncated', 'Enabled'],
            ['auto-continue-on-truncated-max-attempts', '4'],
        ]);
    });

    test('formats text completion profiles with preset in summary and active templates in details', () => {
        const profile = {
            mode: 'tc',
            api: 'koboldcpp',
            'api-url': 'http://127.0.0.1:5001',
            model: 'llama-3',
            preset: 'Default',
            'instruct-state': 'true',
            instruct: 'Llama 3 Instruct',
            context: 'Llama 3',
            'sysprompt-state': 'false',
            sysprompt: 'Ignored Sysprompt',
            tokenizer: 'Llama 3',
        };

        const vm = buildConnectionProfileViewModel(profile, { mode: 'tc' });

        expect(vm.summary).toEqual([
            { key: 'api', labelKey: 'API', value: 'KoboldCpp' },
            { key: 'model', labelKey: 'Model', value: 'llama-3', mono: true },
            { key: 'api-url', labelKey: 'Server URL', value: 'http://127.0.0.1:5001', mono: true },
            { key: 'preset', labelKey: 'Settings Preset', value: 'Default' },
        ]);

        expect(vm.details).toEqual([
            { key: 'instruct', labelKey: 'Instruct Template', value: 'Llama 3 Instruct' },
            { key: 'context', labelKey: 'Context Template', value: 'Llama 3' },
            { key: 'tokenizer', labelKey: 'Tokenizer', value: 'Llama 3' },
        ]);
    });

    test('buildSuggestedProfileName omits trailing dash when preset is absent', () => {
        expect(buildSuggestedProfileName({ api: 'vertexai', model: 'gemini-4-carbon' }))
            .toBe('vertexai gemini-4-carbon');
        expect(buildSuggestedProfileName({ api: 'koboldcpp', model: 'llama-3', preset: 'Creative' }))
            .toBe('koboldcpp llama-3 - Creative');
        expect(buildSuggestedProfileName({ api: 'openai', model: '', preset: '' }))
            .toBe('openai');
        expect(buildSuggestedProfileName({ preset: 'OnlyPreset' }))
            .toBe('OnlyPreset');
    });
});
