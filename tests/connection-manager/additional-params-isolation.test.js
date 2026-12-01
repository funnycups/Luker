// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import {
    normalizeConnectionProfile,
    resolveProfileCommandExecution,
} from '../../public/scripts/extensions/connection-manager/profile-normalization.js';

const settings = { connectionManager: { profiles: [] } };
jest.unstable_mockModule('../../public/script.js', () => ({ CONNECT_API_MAP: {} }));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({ extension_settings: settings }));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    chat_completion_sources: {
        CUSTOM: 'custom',
        MAKERSUITE: 'makersuite',
        OPENAI: 'openai',
    },
    proxies: [],
}));

const { resolveChatCompletionRequestProfile } = await import(
    '../../public/scripts/extensions/connection-manager/profile-resolver.js'
);

describe('Bug 1: legacy cc connection profile normalization clears additional parameters on switch', () => {
    test('backfills missing additional-parameter fields on legacy cc profiles so switching clears stale values', () => {
        const legacyGeminiProfile = {
            id: 'legacy-gemini',
            name: 'Legacy Gemini',
            mode: 'cc',
            api: 'makersuite',
            model: 'gemini-3.1-pro-preview',
        };

        const mutated = normalizeConnectionProfile(legacyGeminiProfile);

        expect(mutated).toBe(true);
        expect(legacyGeminiProfile['custom-include-body']).toBe('');
        expect(legacyGeminiProfile['custom-exclude-body']).toBe('');
        expect(legacyGeminiProfile['custom-include-headers']).toBe('');
        expect(legacyGeminiProfile['custom-models']).toBe('[]');

        for (const command of ['custom-include-body', 'custom-exclude-body', 'custom-include-headers']) {
            expect(resolveProfileCommandExecution(legacyGeminiProfile, command)).toEqual({
                skip: false,
                argument: '',
                forceEmpty: true,
            });
        }
    });

    test('backfills nullish additional-parameter fields while preserving non-empty values', () => {
        const profile = {
            id: 'partial-cc',
            name: 'Partial CC',
            mode: 'cc',
            api: 'custom',
            'custom-models': '[]',
            'custom-include-body': 'top_k: 20',
            'custom-exclude-body': null,
            'custom-include-headers': undefined,
        };

        const mutated = normalizeConnectionProfile(profile);

        expect(mutated).toBe(true);
        expect(profile['custom-include-body']).toBe('top_k: 20');
        expect(profile['custom-exclude-body']).toBe('');
        expect(profile['custom-include-headers']).toBe('');
    });

    test('respects profile.exclude by skipping backfill and command execution for excluded additional parameters', () => {
        const excludedProfile = {
            id: 'excluded-cc',
            name: 'Excluded Params',
            mode: 'cc',
            api: 'makersuite',
            'custom-models': '[]',
            exclude: ['custom-include-body', 'custom-include-headers'],
        };

        const mutated = normalizeConnectionProfile(excludedProfile);

        expect(mutated).toBe(true);
        expect(Object.hasOwn(excludedProfile, 'custom-include-body')).toBe(false);
        expect(excludedProfile['custom-exclude-body']).toBe('');
        expect(Object.hasOwn(excludedProfile, 'custom-include-headers')).toBe(false);

        expect(resolveProfileCommandExecution(excludedProfile, 'custom-include-body')).toEqual({ skip: true });
        expect(resolveProfileCommandExecution(excludedProfile, 'custom-exclude-body')).toEqual({
            skip: false,
            argument: '',
            forceEmpty: true,
        });
        expect(resolveProfileCommandExecution(excludedProfile, 'custom-include-headers')).toEqual({ skip: true });
    });

    test('does not execute an excluded field even if a stale value remains on the profile object', () => {
        const staleExcludedProfile = {
            id: 'stale-excluded',
            name: 'Stale Excluded',
            mode: 'cc',
            api: 'makersuite',
            'custom-include-body': 'reasoning_effort: high',
            exclude: ['custom-include-body'],
        };

        expect(resolveProfileCommandExecution(staleExcludedProfile, 'custom-include-body')).toEqual({ skip: true });
    });

    test('does not backfill cc additional-parameter fields on non-cc profiles', () => {
        const tcProfile = {
            id: 'tc-1',
            name: 'Legacy TC',
            mode: 'tc',
            api: 'kobold',
        };

        normalizeConnectionProfile(tcProfile);

        expect(Object.hasOwn(tcProfile, 'custom-include-body')).toBe(false);
        expect(Object.hasOwn(tcProfile, 'custom-exclude-body')).toBe(false);
        expect(Object.hasOwn(tcProfile, 'custom-include-headers')).toBe(false);
    });
});

describe('Bug 2: profile-resolver always overrides additional parameters to prevent main-API bleed', () => {
    beforeEach(() => {
        settings.connectionManager.profiles = [];
    });

    test('emits empty additional-parameter overrides when a profile omits those keys', () => {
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
            custom_include_body: '',
            custom_exclude_body: '',
            custom_include_headers: '',
        });
    });

    test('preserves explicit additional-parameter values declared on the profile', () => {
        settings.connectionManager.profiles = [
            {
                name: 'Custom With Params',
                mode: 'cc',
                api: 'custom',
                model: 'gpt-5',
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
});
