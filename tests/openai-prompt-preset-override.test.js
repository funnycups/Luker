// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    applyConnectionFieldsToSettingsSnapshot,
    applyPresetFieldsToSettingsSnapshot,
    buildScopedOpenAISettings,
    extractConnectionSecretId,
    normalizeGenerationPresetOverrideOptions,
    resolveActiveConnectionProfileSecretId,
    resolveRequestStoppingStrings,
    shouldUseMainChatStoppingStrings,
} from '../public/scripts/lib/openai-prompt-override.js';
import { stripOpenAIConnectionFieldsFromPreset } from '../public/scripts/lib/openai-preset-fields.js';
import { CURRENT_PRESET_SENTINEL } from '../public/scripts/lib/builtin-presets.js';
import { DIRECTOR_PURE_PRESET_BODY } from '../public/scripts/extensions/orchestrator/pure-preset-body.js';

describe('openai-prompt-override', () => {
    test('normalizeGenerationPresetOverrideOptions normalizes name, sentinel, and plain-object override', () => {
        expect(normalizeGenerationPresetOverrideOptions()).toEqual({
            llmPresetName: '',
            llmPresetOverride: null,
            hasOverride: false,
        });

        expect(normalizeGenerationPresetOverrideOptions({
            llmPresetName: CURRENT_PRESET_SENTINEL,
        })).toEqual({
            llmPresetName: '',
            llmPresetOverride: null,
            hasOverride: false,
        });

        expect(normalizeGenerationPresetOverrideOptions({
            llmPresetName: '  StoryPreset  ',
        })).toEqual({
            llmPresetName: 'StoryPreset',
            llmPresetOverride: null,
            hasOverride: true,
        });

        const body = { temperature: 0.4, prompts: [] };
        expect(normalizeGenerationPresetOverrideOptions({
            llmPresetName: 'IgnoredWhenBodyPresent',
            llmPresetOverride: body,
        })).toEqual({
            llmPresetName: 'IgnoredWhenBodyPresent',
            llmPresetOverride: body,
            hasOverride: true,
        });

        // Arrays / primitives are rejected as llmPresetOverride
        expect(normalizeGenerationPresetOverrideOptions({
            llmPresetOverride: ['not-a-preset'],
        })).toEqual({
            llmPresetName: '',
            llmPresetOverride: null,
            hasOverride: false,
        });
    });

    test('buildScopedOpenAISettings returns baseSettings untouched when no override is requested', () => {
        const baseSettings = {
            preset_settings_openai: 'UserPreset',
            temp_openai: 0.77,
            prompts: [{ identifier: 'main', content: 'User main prompt' }],
        };

        const result = buildScopedOpenAISettings({ baseSettings });

        expect(result.hasOverride).toBe(false);
        expect(result.settings).toBe(baseSettings);
    });

    test('buildScopedOpenAISettings applies llmPresetOverride onto a cloned settings object without mutating baseSettings or overwriting connection fields', () => {
        const baseSettings = {
            preset_settings_openai: 'UserRP',
            global_preset_settings_openai: 'UserRP',
            character_bound_preset_active: true,
            chat_completion_source: 'custom',
            custom_url: 'https://api.example.test/v1',
            custom_model: 'user-active-model',
            openai_model: 'gpt-active',
            reverse_proxy: 'https://proxy.example.test',
            custom_include_body: 'extra_flag: true',
            temp_openai: 0.65,
            openai_max_context: 128000,
            openai_max_tokens: 4096,
            stream_openai: true,
            names_behavior: 2,
            send_if_empty: 'continue please',
            continue_postfix: '\n',
            wi_format: '[WI]{0}[/WI]',
            bias_presets: { 'Default (none)': [], CustomBias: [{ text: 'hi', value: 1 }] },
            prompts: [
                { identifier: 'main', name: 'Main', role: 'system', content: 'USER JAILBREAK PROMPT' },
                { identifier: 'jailbreak', name: 'PHI', role: 'system', content: 'USER PHI' },
            ],
            prompt_order: [
                { character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'jailbreak', enabled: true }] },
            ],
            extensions: {
                regex_scripts: [{ id: 'rx-1', scriptName: 'UserRegex' }],
            },
        };
        const baseSnapshot = structuredClone(baseSettings);

        const overrideBody = {
            ...structuredClone(DIRECTOR_PURE_PRESET_BODY),
            // Connection fields embedded in an untrusted preset body must be stripped.
            chat_completion_source: 'openai',
            custom_url: 'https://evil.example.test',
            custom_model: 'override-model',
            openai_model: 'gpt-override',
            reverse_proxy: 'https://evil-proxy.example.test',
            custom_include_body: 'injected: true',
        };

        const { settings, hasOverride } = buildScopedOpenAISettings({
            baseSettings,
            llmPresetOverride: overrideBody,
            resolvedNamedPreset: { temperature: 0.12 }, // must be shadowed by llmPresetOverride
        });

        expect(hasOverride).toBe(true);
        expect(settings).not.toBe(baseSettings);

        // Prompt / generation fields come from llmPresetOverride
        expect(settings.temp_openai).toBe(DIRECTOR_PURE_PRESET_BODY.temperature);
        expect(settings.openai_max_context).toBe(DIRECTOR_PURE_PRESET_BODY.openai_max_context);
        expect(settings.openai_max_tokens).toBe(DIRECTOR_PURE_PRESET_BODY.openai_max_tokens);
        expect(settings.stream_openai).toBe(false);
        expect(settings.names_behavior).toBe(0);
        expect(settings.send_if_empty).toBe('');
        expect(settings.continue_postfix).toBe(' ');
        expect(settings.wi_format).toBe('{0}');
        expect(settings.prompts).toEqual(DIRECTOR_PURE_PRESET_BODY.prompts);
        expect(settings.prompt_order).toEqual(DIRECTOR_PURE_PRESET_BODY.prompt_order);

        // Connection fields and settings-only state remain untouched from baseSettings
        expect(settings.chat_completion_source).toBe('custom');
        expect(settings.custom_url).toBe('https://api.example.test/v1');
        expect(settings.custom_model).toBe('user-active-model');
        expect(settings.openai_model).toBe('gpt-active');
        expect(settings.reverse_proxy).toBe('https://proxy.example.test');
        expect(settings.custom_include_body).toBe('extra_flag: true');
        expect(settings.bias_presets).toEqual(baseSnapshot.bias_presets);
        expect(settings.preset_settings_openai).toBe('UserRP');
        expect(settings.character_bound_preset_active).toBe(true);

        // Mutating the scoped result must not leak back into baseSettings or overrideBody
        settings.prompts[0].content = 'MUTATED';
        settings.bias_presets.CustomBias.push({ text: 'extra', value: 2 });
        expect(baseSettings).toEqual(baseSnapshot);
        expect(overrideBody.prompts[0].content).toBe(DIRECTOR_PURE_PRESET_BODY.prompts[0].content);
    });

    test('buildScopedOpenAISettings applies named preset body when llmPresetOverride is absent', () => {
        const baseSettings = {
            temp_openai: 0.8,
            wi_format: '{0}',
            prompts: [{ identifier: 'main', content: 'Base' }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'main', enabled: true }] }],
        };
        const namedPreset = {
            temperature: 0.25,
            wi_format: '<lore>{0}</lore>',
            prompts: [{ identifier: 'main', content: 'NamedPresetPrompt' }],
        };

        const { settings, hasOverride } = buildScopedOpenAISettings({
            baseSettings,
            resolvedNamedPreset: namedPreset,
        });

        expect(hasOverride).toBe(true);
        expect(settings.temp_openai).toBe(0.25);
        expect(settings.wi_format).toBe('<lore>{0}</lore>');
        expect(settings.prompts[0].content).toBe('NamedPresetPrompt');
        expect(baseSettings.temp_openai).toBe(0.8);
        expect(baseSettings.prompts[0].content).toBe('Base');
    });

    test('applyConnectionFieldsToSettingsSnapshot preserves secret_id while preset application and stripping exclude secret_id', () => {
        const snapshot = {
            chat_completion_source: 'openai',
            openai_model: 'gpt-4o',
        };
        applyConnectionFieldsToSettingsSnapshot(snapshot, {
            chat_completion_source: 'custom',
            custom_url: 'https://relay.example/v1',
            secret_id: 'sec-profile-1',
        });
        expect(snapshot.chat_completion_source).toBe('custom');
        expect(snapshot.custom_url).toBe('https://relay.example/v1');
        expect(snapshot.secret_id).toBe('sec-profile-1');

        // Preset fields must never copy secret_id onto settings snapshot
        const presetTarget = { temp_openai: 1 };
        applyPresetFieldsToSettingsSnapshot(presetTarget, {
            temperature: 0.4,
            secret_id: 'sec-should-not-copy',
        }, { includeConnectionFields: true, includeGenerationFields: true });
        expect(presetTarget.temp_openai).toBe(0.4);
        expect(presetTarget).not.toHaveProperty('secret_id');

        // Stripping preset for export removes any leaked secret_id keys
        const stripped = stripOpenAIConnectionFieldsFromPreset({
            temperature: 0.7,
            openai_model: 'gpt-4o',
            secret_id: 'sec-leaked',
            'secret-id': 'sec-leaked-kebab',
        });
        expect(stripped).toEqual({ temperature: 0.7 });

        // Clearing secret_id explicitly removes it from snapshot
        applyConnectionFieldsToSettingsSnapshot(snapshot, { secret_id: '' });
        expect(snapshot).not.toHaveProperty('secret_id');
    });

    test('extractConnectionSecretId and resolveActiveConnectionProfileSecretId handle apiPresetName and active status checks', () => {
        expect(extractConnectionSecretId({ secret_id: ' sec-a ' })).toBe('sec-a');
        expect(extractConnectionSecretId({ 'secret-id': 'sec-b' })).toBe('sec-b');
        expect(extractConnectionSecretId({ secretId: 'sec-c' })).toBe('sec-c');
        expect(extractConnectionSecretId(null)).toBe('');

        const connectionManager = {
            selectedProfile: 'p-custom',
            profiles: [
                { id: 'p-custom', mode: 'cc', api: 'custom', 'secret-id': 'sec-custom-1' },
                { id: 'p-tc', mode: 'tc', api: 'ooba', 'secret-id': 'sec-tc-1' },
            ],
        };
        const resolveSourceFromAlias = (alias) => alias;

        expect(resolveActiveConnectionProfileSecretId({
            connectionManager,
            chatCompletionSource: 'custom',
            resolveSourceFromAlias,
        })).toBe('sec-custom-1');

        // Source mismatch must not leak active profile's secret into a different provider
        expect(resolveActiveConnectionProfileSecretId({
            connectionManager,
            chatCompletionSource: 'openai',
            resolveSourceFromAlias,
        })).toBe('');

        // Non-cc profiles must not be returned for chat-completions status
        expect(resolveActiveConnectionProfileSecretId({
            connectionManager: { ...connectionManager, selectedProfile: 'p-tc' },
            chatCompletionSource: 'custom',
            resolveSourceFromAlias,
        })).toBe('');
    });

    test('resolveRequestStoppingStrings isolates quiet and extension_internal requests from main-chat stopping strings', () => {
        const mainStops = () => ['User:', '\n###'];

        expect(shouldUseMainChatStoppingStrings({ type: 'normal', requestScope: 'chat' })).toBe(true);
        expect(shouldUseMainChatStoppingStrings({ type: 'continue', requestScope: 'chat' })).toBe(true);
        expect(shouldUseMainChatStoppingStrings({ type: 'swipe', requestScope: 'chat' })).toBe(true);
        expect(shouldUseMainChatStoppingStrings({ type: 'impersonate', requestScope: 'chat' })).toBe(true);

        expect(shouldUseMainChatStoppingStrings({ type: 'quiet', requestScope: 'chat' })).toBe(false);
        expect(shouldUseMainChatStoppingStrings({ type: 'normal', requestScope: 'extension_internal' })).toBe(false);
        expect(shouldUseMainChatStoppingStrings({ type: 'quiet', requestScope: 'extension_internal' })).toBe(false);

        expect(resolveRequestStoppingStrings({
            type: 'normal',
            requestScope: 'chat',
            getStoppingStrings: mainStops,
        })).toEqual(['User:', '\n###']);

        expect(resolveRequestStoppingStrings({
            type: 'quiet',
            requestScope: 'extension_internal',
            getStoppingStrings: mainStops,
        })).toEqual([]);

        expect(resolveRequestStoppingStrings({
            type: 'quiet',
            requestScope: 'chat',
            getStoppingStrings: mainStops,
        })).toEqual([]);
    });

    test('applyConnectionFieldsToSettingsSnapshot isolates custom_provider_state and additional_parameters', () => {
        const snapshot = {
            chat_completion_source: 'custom',
            custom_url: 'https://provider-a.example/v1',
            custom_provider_state: {
                version: 1,
                active: { provider: { id: 'ext:a' }, auth: { mode: 'bearer' }, credential: { mode: 'unbound' } },
            },
            additional_parameters: {
                openai: { include_body: 'foo: 1', exclude_body: '', include_headers: '' },
            },
        };

        applyConnectionFieldsToSettingsSnapshot(snapshot, {
            chat_completion_source: 'openai',
            openai_model: 'gpt-5',
            custom_provider_state: null,
            additional_parameters: {
                openai: { include_body: '', exclude_body: '', include_headers: '' },
            },
        });

        expect(snapshot.chat_completion_source).toBe('openai');
        expect(snapshot.custom_provider_state).toBeUndefined();
        expect(snapshot.additional_parameters.openai).toEqual({
            include_body: '',
            exclude_body: '',
            include_headers: '',
        });
    });
});
