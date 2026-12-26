// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import {
    CC_PROFILE_DEFAULTS,
    normalizeConnectionProfile,
    resolveChatProfileKnobs,
    resolveProfileCommandExecution,
} from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

const settings = { connectionManager: { profiles: [] } };
const proxies = [];
jest.unstable_mockModule('../../public/script.js', () => ({ CONNECT_API_MAP: {} }));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({ extension_settings: settings }));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    chat_completion_sources: {
        CUSTOM: 'custom',
        MAKERSUITE: 'makersuite',
        OPENAI: 'openai',
    },
    proxies,
}));

const { resolveChatCompletionRequestProfile } = await import(
    '../../public/scripts/extensions/connection-manager/profile-resolver.js'
);

describe('CC profile normalization avoids in-place default backfill while command execution applies canonical resets', () => {
    test('does not mutate undeclared CC_PROFILE_DEFAULTS fields onto minimal cc profiles while resolveProfileCommandExecution computes canonical resets', () => {
        const legacyGeminiProfile = {
            id: 'legacy-gemini',
            name: 'Legacy Gemini',
            mode: 'cc',
            api: 'makersuite',
            model: 'gemini-3.1-pro-preview',
        };

        const mutated = normalizeConnectionProfile(legacyGeminiProfile);

        expect(mutated).toBe(false);
        for (const field of Object.keys(CC_PROFILE_DEFAULTS)) {
            expect(Object.hasOwn(legacyGeminiProfile, field)).toBe(false);
        }
        expect(Object.hasOwn(legacyGeminiProfile, 'exclude')).toBe(false);

        for (const command of ['custom-include-body', 'custom-exclude-body', 'custom-include-headers']) {
            expect(resolveProfileCommandExecution(legacyGeminiProfile, command)).toEqual({
                skip: false,
                argument: '',
                forceEmpty: true,
            });
        }
        expect(resolveProfileCommandExecution(legacyGeminiProfile, 'function-calling-plain-text')).toEqual({
            skip: false,
            argument: 'false',
            forceEmpty: false,
        });
        expect(resolveProfileCommandExecution(legacyGeminiProfile, 'prompt-post-processing')).toEqual({
            skip: false,
            argument: 'none',
            forceEmpty: false,
        });
    });

    test('preserves explicit values and skips api-url reset on partial cc profiles without api', () => {
        const profile = {
            id: 'partial-cc',
            name: 'Partial CC',
            mode: 'cc',
            'custom-models': '[]',
            'custom-include-body': 'top_k: 20',
            'custom-exclude-body': null,
            'custom-include-headers': undefined,
            'function-calling-plain-text': 'true',
            'prompt-post-processing': 'merge',
        };

        const mutated = normalizeConnectionProfile(profile);

        expect(mutated).toBe(false);
        expect(profile['custom-include-body']).toBe('top_k: 20');
        expect(profile['custom-exclude-body']).toBeNull();
        expect(profile['custom-include-headers']).toBeUndefined();
        expect(profile['function-calling-plain-text']).toBe('true');
        expect(profile['prompt-post-processing']).toBe('merge');
        expect(resolveProfileCommandExecution(profile, 'custom-exclude-body')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(profile, 'custom-include-headers')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(profile, 'api-url')).toEqual({ skip: true });
    });

    test('strips legacy profile.exclude without writing undeclared fields while execution still resets them', () => {
        const legacyExcludedProfile = {
            id: 'legacy-excluded-cc',
            name: 'Legacy Excluded',
            mode: 'cc',
            api: 'makersuite',
            'custom-models': '[]',
            exclude: ['custom-include-body', 'function-calling-plain-text'],
        };

        const mutated = normalizeConnectionProfile(legacyExcludedProfile);

        expect(mutated).toBe(true);
        expect(Object.hasOwn(legacyExcludedProfile, 'exclude')).toBe(false);
        expect(Object.hasOwn(legacyExcludedProfile, 'custom-include-body')).toBe(false);
        expect(Object.hasOwn(legacyExcludedProfile, 'function-calling-plain-text')).toBe(false);
        expect(resolveProfileCommandExecution(legacyExcludedProfile, 'custom-include-body')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(legacyExcludedProfile, 'function-calling-plain-text')).toEqual({
            skip: false,
            argument: 'false',
            forceEmpty: false,
        });
    });

    test('resolveProfileCommandExecution executes stored field even if an unnormalized object still carries exclude', () => {
        const unnormalized = {
            id: 'stale-excluded',
            name: 'Stale Excluded',
            mode: 'cc',
            api: 'makersuite',
            'custom-include-body': 'reasoning_effort: high',
            exclude: ['custom-include-body'],
        };

        expect(resolveProfileCommandExecution(unnormalized, 'custom-include-body')).toEqual({
            skip: false,
            argument: 'reasoning_effort: high',
            forceEmpty: true,
        });
    });

    test('does not backfill cc fields on non-cc profiles and strips legacy exclude', () => {
        const tcProfile = {
            id: 'tc-1',
            name: 'Legacy TC',
            mode: 'tc',
            api: 'kobold',
            exclude: ['model'],
        };

        const mutated = normalizeConnectionProfile(tcProfile);

        expect(mutated).toBe(true);
        expect(Object.hasOwn(tcProfile, 'exclude')).toBe(false);
        expect(Object.hasOwn(tcProfile, 'custom-include-body')).toBe(false);
        expect(Object.hasOwn(tcProfile, 'function-calling-plain-text')).toBe(false);
    });
});

describe('resolveChatProfileKnobs and profile-resolver isolation against main-API bleed', () => {
    beforeEach(() => {
        settings.connectionManager.profiles = [];
    });

    test('emits explicit safe defaults for all cc knobs when a profile omits those keys', () => {
        settings.connectionManager.profiles = [
            {
                name: 'Legacy Gemini',
                mode: 'cc',
                api: 'makersuite',
                model: 'gemini-3.1-pro-preview',
            },
        ];

        const { apiSettingsOverride } = resolveChatCompletionRequestProfile({
            profileName: 'Legacy Gemini',
            defaultSource: 'custom',
        });

        expect(apiSettingsOverride).toMatchObject({
            chat_completion_source: 'makersuite',
            google_model: 'gemini-3.1-pro-preview',
            base_url: '',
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
            openrouter_providers: [],
            openrouter_quantizations: [],
            openrouter_allow_fallbacks: true,
            openrouter_use_fallback: false,
            openrouter_middleout: 'on',
            custom_include_body: '',
            custom_exclude_body: '',
            custom_include_headers: '',
            secret_id: '',
            reverse_proxy: '',
            proxy_password: '',
        });
    });

    test('normalizes prompt-post-processing "none" to empty string and preserves explicit knob values', () => {
        const noneKnobs = resolveChatProfileKnobs({ 'prompt-post-processing': 'none' });
        expect(noneKnobs.customPromptPostProcessing).toBe('');

        settings.connectionManager.profiles = [
            {
                name: 'Custom With Params',
                mode: 'cc',
                api: 'custom',
                model: 'gpt-5',
                'prompt-post-processing': 'strict',
                'function-calling-plain-text': 'true',
                'function-calling-plain-text-error-retry': 'true',
                'function-calling-plain-text-error-retry-max-attempts': '5',
                'claude-enable-system-prompt-cache': 'true',
                'claude-extended-ttl': 'true',
                'claude-caching-at-depth': '2',
                'gemini-enable-system-prompt-cache': 'true',
                'gemini-enable-history-cache': 'true',
                'gemini-cache-keep-recent-turns': '4',
                'openrouter-providers': '["Anthropic"]',
                'openrouter-quantizations': '["fp8"]',
                'openrouter-allow-fallbacks': 'false',
                'openrouter-use-fallback': 'true',
                'openrouter-middleout': 'off',
                'custom-include-body': 'reasoning_effort: high\n',
                'custom-exclude-body': '- top_p\n',
                'custom-include-headers': 'X-Test: 1\n',
            },
        ];

        const { apiSettingsOverride } = resolveChatCompletionRequestProfile({
            profileName: 'Custom With Params',
            defaultSource: 'makersuite',
        });

        expect(apiSettingsOverride).toMatchObject({
            chat_completion_source: 'custom',
            custom_model: 'gpt-5',
            custom_prompt_post_processing: 'strict',
            function_calling_plain_text: true,
            function_calling_plain_text_error_retry: true,
            function_calling_plain_text_error_retry_max_attempts: 5,
            claude_enable_system_prompt_cache: true,
            claude_extended_ttl: true,
            claude_caching_at_depth: 2,
            gemini_enable_system_prompt_cache: true,
            gemini_enable_history_cache: true,
            gemini_cache_keep_recent_turns: 4,
            openrouter_providers: ['Anthropic'],
            openrouter_quantizations: ['fp8'],
            openrouter_allow_fallbacks: false,
            openrouter_use_fallback: true,
            openrouter_middleout: 'off',
            custom_include_body: 'reasoning_effort: high\n',
            custom_exclude_body: '- top_p\n',
            custom_include_headers: 'X-Test: 1\n',
        });
    });

    test('coerces null or undefined additional-parameter fields on a profile to empty strings', () => {
        settings.connectionManager.profiles = [
            {
                name: 'Nullish Params',
                mode: 'cc',
                api: 'makersuite',
                'custom-include-body': null,
                'custom-exclude-body': undefined,
                'custom-include-headers': null,
            },
        ];

        const { apiSettingsOverride } = resolveChatCompletionRequestProfile({
            profileName: 'Nullish Params',
            defaultSource: 'custom',
        });

        expect(apiSettingsOverride.custom_include_body).toBe('');
        expect(apiSettingsOverride.custom_exclude_body).toBe('');
        expect(apiSettingsOverride.custom_include_headers).toBe('');
    });

    test('preserves inline proxy-url and proxy-password when profile.proxy is the None sentinel', () => {
        proxies.splice(0, proxies.length, { name: 'None', url: '', password: '' });
        settings.connectionManager.profiles = [
            {
                name: 'Inline Proxy With None Sentinel',
                mode: 'cc',
                api: 'openai',
                proxy: 'None',
                'proxy-url': 'https://inline-proxy.example/v1',
                'proxy-password': 'inline-proxy-secret',
            },
        ];

        const { apiSettingsOverride } = resolveChatCompletionRequestProfile({
            profileName: 'Inline Proxy With None Sentinel',
            defaultSource: 'openai',
        });

        expect(apiSettingsOverride.reverse_proxy).toBe('https://inline-proxy.example/v1');
        expect(apiSettingsOverride.proxy_password).toBe('inline-proxy-secret');
        proxies.splice(0, proxies.length);
    });

    test('maps legacy custom-include-* onto non-custom additional_parameters when additional-parameters is missing or empty while preserving self-supplied auth isolation and explicit additional-parameters precedence', () => {
        settings.connectionManager.profiles = [
            {
                name: 'Legacy Gemini Params',
                mode: 'cc',
                api: 'makersuite',
                model: 'gemini-2.5-pro',
                'custom-include-body': 'generationConfig:\n  topK: 16\n',
                'custom-exclude-body': '- safetySettings\n',
                'custom-include-headers': 'X-Legacy-Header: enabled\n',
            },
            {
                name: 'Legacy Self Auth Relay',
                mode: 'cc',
                api: 'openai',
                model: 'gpt-4o',
                'base-url': 'https://relay.example/v1',
                'custom-include-body': 'service_tier: flex\n',
                'custom-include-headers': 'Authorization: Bearer sk-self-supplied\n',
            },
            {
                name: 'Modern Gemini Params',
                mode: 'cc',
                api: 'makersuite',
                model: 'gemini-2.5-pro',
                'additional-parameters': JSON.stringify({
                    include_body: 'generationConfig:\n  topK: 32',
                    exclude_body: '- cachedContent',
                    include_headers: 'X-Modern: 1',
                }),
                'custom-include-body': 'ignored: true',
            },
        ];

        const legacyResolved = resolveChatCompletionRequestProfile({
            profileName: 'Legacy Gemini Params',
            defaultSource: 'openai',
        });
        expect(legacyResolved.apiSettingsOverride.additional_parameters).toEqual({
            makersuite: {
                include_body: 'generationConfig:\n  topK: 16\n',
                exclude_body: '- safetySettings\n',
                include_headers: 'X-Legacy-Header: enabled\n',
            },
        });

        const selfAuthResolved = resolveChatCompletionRequestProfile({
            profileName: 'Legacy Self Auth Relay',
            defaultSource: 'openai',
        });
        expect(selfAuthResolved.apiSettingsOverride.additional_parameters).toEqual({
            openai: {
                include_body: '',
                exclude_body: '',
                include_headers: '',
            },
        });
        expect(selfAuthResolved.apiSettingsOverride.custom_include_headers).toBe('Authorization: Bearer sk-self-supplied\n');

        const modernResolved = resolveChatCompletionRequestProfile({
            profileName: 'Modern Gemini Params',
            defaultSource: 'openai',
        });
        expect(modernResolved.apiSettingsOverride.additional_parameters).toEqual({
            makersuite: {
                include_body: 'generationConfig:\n  topK: 32',
                exclude_body: '- cachedContent',
                include_headers: 'X-Modern: 1',
            },
        });
    });

    test('request-specific profiles retain independent Gemini history cache choices', () => {
        settings.connectionManager.profiles = [
            { name: 'History', mode: 'cc', api: 'openrouter', 'gemini-enable-history-cache': 'true', 'gemini-cache-keep-recent-turns': '3' },
            { name: 'System', mode: 'cc', api: 'openrouter', 'gemini-enable-history-cache': 'false', 'gemini-cache-keep-recent-turns': '2' },
        ];
        expect(resolveChatCompletionRequestProfile({ profileName: 'History' }).apiSettingsOverride).toMatchObject({
            gemini_enable_history_cache: true,
            gemini_cache_keep_recent_turns: 3,
        });
        expect(resolveChatCompletionRequestProfile({ profileName: 'System' }).apiSettingsOverride).toMatchObject({
            gemini_enable_history_cache: false,
            gemini_cache_keep_recent_turns: 2,
        });
    });

    test('legacy profiles emit safe Gemini cache defaults; invalid explicit values fail', () => {
        settings.connectionManager.profiles = [{ name: 'Legacy', mode: 'cc', api: 'openrouter' }];
        const result = resolveChatCompletionRequestProfile({ profileName: 'Legacy' }).apiSettingsOverride;
        expect(result).toMatchObject({
            gemini_enable_history_cache: false,
            gemini_cache_keep_recent_turns: 2,
        });
        settings.connectionManager.profiles[0]['gemini-cache-keep-recent-turns'] = '0';
        expect(() => resolveChatCompletionRequestProfile({ profileName: 'Legacy' })).toThrow('positive integer');
    });
});
