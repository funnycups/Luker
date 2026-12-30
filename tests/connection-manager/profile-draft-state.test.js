// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    applyEffectiveAdvancedToProfile,
    buildEffectiveRuntimeProfile,
    clearLiveAdvanced,
    extractSavedProfileAdvanced,
    getMatchingLiveAdvancedValues,
    hasAdvancedDirtyChanges,
    hasUnsavedConnectionProfileChanges,
    resolveEffectiveProfileAdvanced,
    setLiveAdvancedField,
} from '../../public/scripts/extensions/connection-manager/profile-draft-state.js';

describe('liveAdvanced staging and runtime resolution', () => {
    test('setLiveAdvancedField stages diffs without mutating saved profile and prunes back to clean on revert', () => {
        const cmSettings = {};
        const profile = { id: 'p1', mode: 'cc', name: 'Main', 'request-timeout': 5 };

        expect(setLiveAdvancedField(cmSettings, profile, 'cc', 'request-timeout', 20)).toBe(true);
        expect(profile['request-timeout']).toBe(5);
        expect(cmSettings.liveAdvanced).toEqual({
            profileId: 'p1',
            values: { 'request-timeout': 20 },
        });
        expect(hasAdvancedDirtyChanges(profile, cmSettings, 'cc')).toBe(true);

        const effective = resolveEffectiveProfileAdvanced(profile, cmSettings, 'cc');
        expect(effective.requestTimeout).toBe(20);

        const runtime = buildEffectiveRuntimeProfile(profile, cmSettings);
        expect(runtime).not.toBe(profile);
        expect(runtime['request-timeout']).toBe(20);
        expect(profile['request-timeout']).toBe(5);

        // Reverting back to saved value deletes liveAdvanced cleanly
        expect(setLiveAdvancedField(cmSettings, profile, 'cc', 'request-timeout', 5)).toBe(true);
        expect(cmSettings.liveAdvanced).toBeUndefined();
        expect(hasAdvancedDirtyChanges(profile, cmSettings, 'cc')).toBe(false);
        expect(buildEffectiveRuntimeProfile(profile, cmSettings)).toBe(profile);
    });

    test('liveAdvanced is ignored when profileId does not match', () => {
        const cmSettings = {
            liveAdvanced: {
                profileId: 'p1',
                values: { 'network-proxy': 'http://127.0.0.1:7890', 'request-timeout': 30 },
            },
        };
        const otherProfile = { id: 'p2', mode: 'cc', name: 'Other', 'request-timeout': 2 };

        expect(getMatchingLiveAdvancedValues(cmSettings, otherProfile)).toBeNull();
        expect(hasAdvancedDirtyChanges(otherProfile, cmSettings, 'cc')).toBe(false);
        expect(buildEffectiveRuntimeProfile(otherProfile, cmSettings)).toBe(otherProfile);
    });

    test('network-proxy is restricted to cc mode', () => {
        const cmSettings = {};
        const tcProfile = { id: 'tc1', mode: 'tc', name: 'LocalTC' };
        expect(setLiveAdvancedField(cmSettings, tcProfile, 'tc', 'network-proxy', 'http://127.0.0.1:7890')).toBe(false);
        expect(cmSettings.liveAdvanced).toBeUndefined();
    });

    test('toggling auto-continue on, editing max attempts, and toggling back off prunes liveAdvanced cleanly', () => {
        const cmSettings = {};
        const profile = { id: 'p1', mode: 'cc', name: 'Main' };

        setLiveAdvancedField(cmSettings, profile, 'cc', 'auto-continue-on-truncated', true);
        setLiveAdvancedField(cmSettings, profile, 'cc', 'auto-continue-on-truncated-max-attempts', 6);
        expect(hasAdvancedDirtyChanges(profile, cmSettings, 'cc')).toBe(true);
        expect(buildEffectiveRuntimeProfile(profile, cmSettings)).toMatchObject({
            'auto-continue-on-truncated': true,
            'auto-continue-on-truncated-max-attempts': 6,
        });

        setLiveAdvancedField(cmSettings, profile, 'cc', 'auto-continue-on-truncated', false);
        expect(cmSettings.liveAdvanced).toBeUndefined();
        expect(hasAdvancedDirtyChanges(profile, cmSettings, 'cc')).toBe(false);
    });

    test('editing retry-status-whitelist on a profile with legacy retry-status-blacklist stages cleanup', () => {
        const cmSettings = {};
        const profile = { id: 'p1', mode: 'cc', 'retry-status-blacklist': '429' };

        setLiveAdvancedField(cmSettings, profile, 'cc', 'retry-status-whitelist', '');
        expect(hasAdvancedDirtyChanges(profile, cmSettings, 'cc')).toBe(true);
        expect(buildEffectiveRuntimeProfile(profile, cmSettings)['retry-status-blacklist']).toBeUndefined();

        const effective = resolveEffectiveProfileAdvanced(profile, cmSettings, 'cc');
        applyEffectiveAdvancedToProfile(profile, effective, 'cc', { clearLegacyBlacklist: true });
        expect('retry-status-blacklist' in profile).toBe(false);
    });

    test('applyEffectiveAdvancedToProfile persists non-default values and omits disabled defaults', () => {
        const target = {
            id: 'p1',
            mode: 'cc',
            'rpm-limit': 10,
            'max-request-retries': 2,
            'retry-status-whitelist': '429',
            'request-timeout': 15,
            'network-proxy': 'http://127.0.0.1:7890',
            'auto-continue-on-truncated': true,
        };

        applyEffectiveAdvancedToProfile(target, {
            rpmLimit: 0,
            maxRequestRetries: 3,
            retryStatusWhitelist: '429, 500-599',
            requestTimeout: 0,
            networkProxy: '',
            autoContinueOnTruncated: false,
            autoContinueMaxAttempts: 3,
            hasLegacyRetryBlacklist: false,
        }, 'cc', { clearLegacyBlacklist: true });

        expect('rpm-limit' in target).toBe(false);
        expect(target['max-request-retries']).toBe(3);
        expect(target['retry-status-whitelist']).toBe('429, 500-599');
        expect('request-timeout' in target).toBe(false);
        expect('network-proxy' in target).toBe(false);
        expect('auto-continue-on-truncated' in target).toBe(false);

        const cmSettings = { liveAdvanced: { profileId: 'p1', values: { 'rpm-limit': 2 } } };
        clearLiveAdvanced(cmSettings);
        expect(cmSettings.liveAdvanced).toBeUndefined();
        expect(extractSavedProfileAdvanced(target, 'cc').maxRequestRetries).toBe(3);
    });
});

describe('hasUnsavedConnectionProfileChanges', () => {
    const baseOai = {
        chat_completion_source: 'custom',
        custom_url: 'http://127.0.0.1:8080/v1',
        custom_model: 'mock-gpt-4o',
        custom_prompt_post_processing: '',
        custom_include_body: '',
        custom_exclude_body: '',
        custom_include_headers: '',
        function_calling_plain_text: false,
        function_calling_plain_text_error_retry: false,
        function_calling_plain_text_error_retry_max_attempts: 3,
        claude_enable_system_prompt_cache: false,
        claude_extended_ttl: false,
        claude_caching_at_depth: -1,
        gemini_enable_system_prompt_cache: false,
        gemini_enable_history_cache: false,
        gemini_cache_keep_recent_turns: 2,
        reverse_proxy: '',
        proxy_password: '',
        base_url: '',
        chat_completion_custom_models: [],
    };

    const baseProfile = {
        id: 'p1',
        mode: 'cc',
        name: 'Mock',
        api: 'custom',
        'api-url': 'http://127.0.0.1:8080/v1',
        model: 'mock-gpt-4o',
        'prompt-post-processing': 'none',
        'stop-strings': '[]',
    };

    test('OpenAI Responses ChatGPT plan compares plan auth and model without being dirtied by hidden manual fields', () => {
        const profile = {
            id: 'p-plan',
            mode: 'cc',
            api: 'openai_responses',
            model: 'plan-a',
            'responses-auth': 'chatgpt',
        };
        const state = {
            profile,
            mainApi: 'openai',
            activeSecretId: 'manual-id',
            oaiSettings: {
                ...baseOai,
                chat_completion_source: 'openai_responses',
                responses_auth: 'chatgpt',
                openai_responses_model: 'plan-a',
                responses_url: 'https://manual.invalid/v1',
                reverse_proxy: 'https://manual.invalid',
                chat_completion_custom_models: ['other'],
                additional_parameters: { openai_responses: { include_headers: 'X-Test: manual' } },
            },
        };
        expect(hasUnsavedConnectionProfileChanges(state)).toBe(false);
        expect(hasUnsavedConnectionProfileChanges({
            ...state,
            oaiSettings: { ...state.oaiSettings, openai_responses_model: 'plan-b' },
        })).toBe(true);
        expect(hasUnsavedConnectionProfileChanges({
            ...state,
            oaiSettings: { ...state.oaiSettings, responses_auth: 'api_key' },
        })).toBe(true);
        expect(hasUnsavedConnectionProfileChanges({
            ...state,
            profile: { ...profile, 'responses-auth': 'api_key' },
        })).toBe(true);
        expect(hasUnsavedConnectionProfileChanges({
            ...state,
            oaiSettings: { ...state.oaiSettings, function_calling_plain_text: true },
        })).toBe(true);
    });

    test('returns false when seeded/clean legacy CC profile matches live settings', () => {
        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: baseOai,
            cmSettings: {},
            powerUser: { custom_stopping_strings: '', start_reply_with: '', reasoning: { name: 'Think XML' } },
        })).toBe(false);
    });

    test('detects prompt-post-processing changes while treating empty and none as equivalent', () => {
        expect(hasUnsavedConnectionProfileChanges({
            profile: { ...baseProfile, 'prompt-post-processing': '' },
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_prompt_post_processing: '' },
        })).toBe(false);

        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_prompt_post_processing: 'strict' },
        })).toBe(true);
    });

    test('detects model, api-url, base-url, additional parameters, and custom-models changes', () => {
        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_model: 'other-model' },
        })).toBe(true);

        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_url: 'http://127.0.0.1:9999/v1' },
        })).toBe(true);

        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, chat_completion_custom_models: ['extra-model'] },
        })).toBe(true);

        const openaiProfile = {
            id: 'p2',
            mode: 'cc',
            api: 'openai',
            model: 'gpt-4o',
            'base-url': 'https://proxy.example/v1',
        };
        const openaiOai = {
            ...baseOai,
            chat_completion_source: 'openai',
            openai_model: 'gpt-4o',
            base_url: 'https://proxy.example/v1',
            additional_parameters: {},
        };
        expect(hasUnsavedConnectionProfileChanges({
            profile: openaiProfile,
            mainApi: 'openai',
            oaiSettings: openaiOai,
        })).toBe(false);
        expect(hasUnsavedConnectionProfileChanges({
            profile: openaiProfile,
            mainApi: 'openai',
            oaiSettings: { ...openaiOai, base_url: 'https://other.example/v1' },
        })).toBe(true);
        expect(hasUnsavedConnectionProfileChanges({
            profile: openaiProfile,
            mainApi: 'openai',
            oaiSettings: { ...openaiOai, additional_parameters: { openai: { include_body: 'foo: bar', exclude_body: '', include_headers: '' } } },
        })).toBe(true);
    });

    test('detects all 9 oai_settings-backed Advanced controls and all 7 liveAdvanced fields', () => {
        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, function_calling_plain_text: true },
        })).toBe(true);

        const claudeProfile = {
            id: 'c1',
            mode: 'cc',
            api: 'claude',
            model: 'claude-sonnet-4-5',
            'claude-enable-system-prompt-cache': 'false',
            'claude-extended-ttl': 'false',
            'claude-caching-at-depth': '-1',
        };
        const claudeOai = {
            ...baseOai,
            chat_completion_source: 'claude',
            claude_model: 'claude-sonnet-4-5',
        };
        expect(hasUnsavedConnectionProfileChanges({
            profile: claudeProfile,
            mainApi: 'openai',
            oaiSettings: claudeOai,
        })).toBe(false);
        expect(hasUnsavedConnectionProfileChanges({
            profile: claudeProfile,
            mainApi: 'openai',
            oaiSettings: { ...claudeOai, claude_enable_system_prompt_cache: true },
        })).toBe(true);
        expect(hasUnsavedConnectionProfileChanges({
            profile: claudeProfile,
            mainApi: 'openai',
            oaiSettings: { ...claudeOai, claude_caching_at_depth: 2 },
        })).toBe(true);

        const orProfile = {
            id: 'or1',
            mode: 'cc',
            api: 'openrouter',
            model: 'google/gemini-2.5-pro',
        };
        const orOai = {
            ...baseOai,
            chat_completion_source: 'openrouter',
            openrouter_model: 'google/gemini-2.5-pro',
            openrouter_providers: [],
            openrouter_quantizations: [],
            openrouter_allow_fallbacks: true,
            openrouter_use_fallback: false,
            openrouter_middleout: 'on',
        };
        expect(hasUnsavedConnectionProfileChanges({
            profile: orProfile,
            mainApi: 'openai',
            oaiSettings: orOai,
        })).toBe(false);
        expect(hasUnsavedConnectionProfileChanges({
            profile: orProfile,
            mainApi: 'openai',
            oaiSettings: { ...orOai, gemini_enable_history_cache: true, gemini_cache_keep_recent_turns: 4 },
        })).toBe(true);

        const cmSettings = {};
        setLiveAdvancedField(cmSettings, baseProfile, 'cc', 'network-proxy', 'http://127.0.0.1:7890');
        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'openai',
            oaiSettings: baseOai,
            cmSettings,
        })).toBe(true);
    });

    test('detects custom-connection v1 snapshot diffs and honors excluded v1 custom-connection', () => {
        const snapshot = {
            version: 1,
            settings: {
                custom_url: 'http://127.0.0.1:8080/v1',
                custom_model: 'mock-gpt-4o',
                custom_include_headers: '',
                custom_include_body: '',
                custom_exclude_body: '',
                custom_prompt_post_processing: '',
            },
            provider: null,
            models: { mode: 'discover', suggestions: [] },
            auth: { mode: 'bearer', required: false },
            credential: { mode: 'none' },
        };
        const v1Profile = {
            ...baseProfile,
            'custom-connection': snapshot,
        };

        expect(hasUnsavedConnectionProfileChanges({
            profile: v1Profile,
            mainApi: 'openai',
            oaiSettings: baseOai,
            customConnectionSnapshot: structuredClone(snapshot),
        })).toBe(false);

        const modifiedSnapshot = structuredClone(snapshot);
        modifiedSnapshot.settings.custom_prompt_post_processing = 'strict';
        expect(hasUnsavedConnectionProfileChanges({
            profile: v1Profile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_prompt_post_processing: 'strict' },
            customConnectionSnapshot: modifiedSnapshot,
        })).toBe(true);

        // Invalid custom_url causes live capture to return null -> dirty
        expect(hasUnsavedConnectionProfileChanges({
            profile: v1Profile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_url: 'not-a-url' },
            customConnectionSnapshot: null,
        })).toBe(true);

        // Excluded v1 skips custom-connection-owned fields
        const excludedProfile = {
            ...baseProfile,
            'custom-connection': { version: 1, excluded: true },
        };
        expect(hasUnsavedConnectionProfileChanges({
            profile: excludedProfile,
            mainApi: 'openai',
            oaiSettings: { ...baseOai, custom_model: 'completely-different', custom_prompt_post_processing: 'strict' },
        })).toBe(false);
    });

    test('respects secret-id and strict-secret-id flags and detects mode switches', () => {
        expect(hasUnsavedConnectionProfileChanges({
            profile: { ...baseProfile, 'secret-id': 'sec-1' },
            mainApi: 'openai',
            oaiSettings: baseOai,
            activeSecretId: 'sec-2',
        })).toBe(true);

        expect(hasUnsavedConnectionProfileChanges({
            profile: { ...baseProfile, 'strict-secret-id': true },
            mainApi: 'openai',
            oaiSettings: baseOai,
            activeSecretId: 'sec-1',
        })).toBe(false);

        expect(hasUnsavedConnectionProfileChanges({
            profile: baseProfile,
            mainApi: 'textgenerationwebui',
            oaiSettings: baseOai,
        })).toBe(true);
    });
});
