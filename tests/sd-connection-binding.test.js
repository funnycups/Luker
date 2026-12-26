import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, jest, test } from '@jest/globals';
import {
    CONNECTION_PROFILE_CAPABLE_SOURCES,
    DIRECT_SECRET_KEY_BY_SOURCE,
    buildSdBindingTransportFields,
    listCompatibleConnectionProfiles,
    resolveSdConnectionBinding,
    resolveSdMinimaxEndpoint,
    resolveSdVertexAiFields,
    resolveSdWorkersAiAccountId,
    validateBoundProfileForModelRefresh,
} from '../public/scripts/extensions/stable-diffusion/connection-binding.js';
import {
    prepareGenerationExtraOptions,
} from '../public/scripts/extensions/stable-diffusion/capabilities.js';
import {
    CHARACTER_REFERENCE_MODES,
    GENERATION_CONFIG_KEYS,
    applyGenerationConfig,
    createGenerationPreset,
    normalizeGenerationPreset,
    normalizeGenerationPresets,
    normalizeReferenceSettings,
    pickGenerationConfig,
} from '../public/scripts/extensions/stable-diffusion/generation-presets.js';

describe('sd connection binding and preset isolation', () => {
    const sampleProfiles = [
        {
            id: 'p1',
            name: 'Gemini Proxy',
            mode: 'cc',
            api: 'makersuite',
            model: 'gemini-2.5-pro',
            'secret-id': 'sec-gemini-1',
            'api-url': 'https://gemini.proxy.example',
            'network-proxy': 'http://127.0.0.1:7890',
        },
        {
            id: 'p2',
            name: 'OpenAI Relay',
            mode: 'cc',
            api: 'custom',
            model: 'gpt-4.1',
            'secret-id': 'sec-custom-1',
            'api-url': 'https://relay.example/v1',
            'network-proxy': 'socks5://127.0.0.1:1080',
        },
        {
            id: 'p3',
            name: 'OpenRouter Main',
            mode: 'cc',
            api: 'openrouter',
            model: 'anthropic/claude-sonnet-4',
            'secret-id': 'sec-or-1',
        },
        {
            id: 'p4',
            name: 'Broken Keyless OpenAI',
            mode: 'cc',
            api: 'openai',
            model: 'gpt-4o',
            'secret-id': '',
        },
        {
            id: 'p5',
            name: 'Pollinations Free',
            mode: 'cc',
            api: 'pollinations',
            'secret-id': '',
        },
    ];

    test('lists all connection-profile-capable sources and filters compatible profiles per source', () => {
        expect(CONNECTION_PROFILE_CAPABLE_SOURCES.has('google')).toBe(true);
        expect(CONNECTION_PROFILE_CAPABLE_SOURCES.has('chat_image')).toBe(true);
        expect(CONNECTION_PROFILE_CAPABLE_SOURCES.has('comfy')).toBe(false);

        expect(listCompatibleConnectionProfiles('google', sampleProfiles).map(p => p.name)).toEqual(['Gemini Proxy']);
        expect(listCompatibleConnectionProfiles('openai', sampleProfiles).map(p => p.name)).toEqual([
            'Broken Keyless OpenAI',
            'OpenAI Relay',
        ]);
        expect(listCompatibleConnectionProfiles('chat_image', sampleProfiles).map(p => p.name)).toEqual([
            'Broken Keyless OpenAI',
            'Gemini Proxy',
            'OpenAI Relay',
            'OpenRouter Main',
            'Pollinations Free',
        ]);
    });

    test('returns direct mode when connection_profile is empty', () => {
        const sd = { source: 'google', model: 'gemini-2.5-flash-image', connection_profile: '' };
        const res = resolveSdConnectionBinding(sd, { connectionProfiles: { list: () => sampleProfiles } });
        expect(res).toEqual({
            mode: 'direct',
            profileName: '',
            secretId: '',
            apiUrl: '',
            reverseProxy: '',
            proxyPassword: '',
            networkProxy: '',
            googleApi: '',
        });
        expect(DIRECT_SECRET_KEY_BY_SOURCE('google', sd)).toBe('api_key_makersuite');
        expect(DIRECT_SECRET_KEY_BY_SOURCE('google', { google_api: 'vertexai' })).toBe('api_key_vertexai');
        expect(DIRECT_SECRET_KEY_BY_SOURCE('novel', {})).toBe('api_key_novel');
    });

    test('resolves bound connection_profile credentials, endpoint, and proxy without overwriting sd.model', () => {
        const sd = {
            source: 'google',
            model: 'gemini-3-pro-image',
            google_api: 'vertexai',
            connection_profile: 'Gemini Proxy',
        };
        const res = resolveSdConnectionBinding(sd, { connectionProfiles: { list: () => sampleProfiles } });
        expect(res).toEqual({
            mode: 'profile',
            profileName: 'Gemini Proxy',
            secretId: 'sec-gemini-1',
            apiUrl: 'https://gemini.proxy.example',
            reverseProxy: '',
            proxyPassword: '',
            networkProxy: 'http://127.0.0.1:7890',
            googleApi: 'makersuite',
        });
        expect(sd.model).toBe('gemini-3-pro-image');
    });

    test('resolves unmigrated legacy reverse_proxy profiles (preset, inline, and None sentinel) while stripping residual secret-id', () => {
        const legacyProfiles = [
            {
                id: 'lp-preset',
                name: 'OpenAI Legacy Preset',
                mode: 'cc',
                api: 'openai',
                proxy: 'Shared Proxy',
                'secret-id': 'sec-official-must-not-leak',
                'base-url': 'https://stale-base.example/v1',
            },
            {
                id: 'lp-none-sentinel',
                name: 'Google Legacy Inline With None',
                mode: 'cc',
                api: 'makersuite',
                proxy: 'None',
                'proxy-url': 'https://inline-gemini-proxy.example',
                'proxy-password': 'inline-proxy-pw',
                'secret-id': 'sec-google-official-must-not-leak',
            },
            {
                id: 'lp-keyless',
                name: 'OpenAI Keyless Reverse Proxy',
                mode: 'cc',
                api: 'openai',
                'proxy-url': 'https://keyless-sd-proxy.example/v1',
                'proxy-password': '',
                'secret-id': '',
            },
        ];
        const proxies = [
            { name: 'None', url: '', password: '' },
            { name: 'Shared Proxy', url: 'https://preset-sd-proxy.example/v1', password: 'preset-sd-pw' },
        ];
        const ctx = {
            connectionProfiles: { list: () => legacyProfiles },
            proxies,
        };

        const fromPreset = resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'OpenAI Legacy Preset' },
            ctx,
        );
        expect(fromPreset).toEqual({
            mode: 'profile',
            profileName: 'OpenAI Legacy Preset',
            secretId: '',
            apiUrl: '',
            reverseProxy: 'https://preset-sd-proxy.example/v1',
            proxyPassword: 'preset-sd-pw',
            networkProxy: '',
            googleApi: '',
        });

        const fromNoneSentinel = resolveSdConnectionBinding(
            { source: 'google', connection_profile: 'Google Legacy Inline With None' },
            ctx,
        );
        expect(fromNoneSentinel).toEqual({
            mode: 'profile',
            profileName: 'Google Legacy Inline With None',
            secretId: '',
            apiUrl: '',
            reverseProxy: 'https://inline-gemini-proxy.example',
            proxyPassword: 'inline-proxy-pw',
            networkProxy: '',
            googleApi: 'makersuite',
        });

        const keylessProxy = resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'OpenAI Keyless Reverse Proxy' },
            ctx,
        );
        expect(keylessProxy).toEqual({
            mode: 'profile',
            profileName: 'OpenAI Keyless Reverse Proxy',
            secretId: '',
            apiUrl: '',
            reverseProxy: 'https://keyless-sd-proxy.example/v1',
            proxyPassword: '',
            networkProxy: '',
            googleApi: '',
        });
    });

    test('throws explicit errors when selected connection_profile is missing, incompatible, or lacks secret_id', () => {
        const ctx = { connectionProfiles: { list: () => sampleProfiles } };

        expect(() => resolveSdConnectionBinding(
            { source: 'google', connection_profile: 'Deleted Profile' },
            ctx,
        )).toThrow(/Deleted Profile/);

        expect(() => resolveSdConnectionBinding(
            { source: 'google', connection_profile: 'OpenRouter Main' },
            ctx,
        )).toThrow(/OpenRouter Main/);

        expect(() => resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'Broken Keyless OpenAI' },
            ctx,
        )).toThrow(/Broken Keyless OpenAI/);

        // Pollinations allows keyless public access
        expect(resolveSdConnectionBinding(
            { source: 'pollinations', connection_profile: 'Pollinations Free' },
            ctx,
        ).mode).toBe('profile');
    });

    test('extractProfileEndpointUrl prefers base-url over ghost api-url for non-custom sources and ignores endpoint enums', () => {
        const profiles = [
            {
                id: 'openai-with-ghost',
                name: 'OpenAI With Ghost',
                mode: 'cc',
                api: 'openai',
                'api-url': 'https://ghost-custom.example/v1',
                'base-url': 'https://real-openai-proxy.example/v1',
                'secret-id': 'sec-oai-1',
            },
            {
                id: 'zai-coding',
                name: 'ZAI Coding',
                mode: 'cc',
                api: 'zai',
                'api-url': 'coding',
                'secret-id': 'sec-zai-1',
            },
            {
                id: 'vertex-region',
                name: 'Vertex Region',
                mode: 'cc',
                api: 'vertexai',
                'api-url': 'us-central1',
                'secret-id': 'sec-vx-1',
            },
        ];
        const ctx = { connectionProfiles: { list: () => profiles } };

        expect(resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'OpenAI With Ghost' },
            ctx,
        ).apiUrl).toBe('https://real-openai-proxy.example/v1');

        expect(resolveSdConnectionBinding(
            { source: 'zai', connection_profile: 'ZAI Coding' },
            ctx,
        ).apiUrl).toBe('');

        expect(resolveSdConnectionBinding(
            { source: 'google', connection_profile: 'Vertex Region' },
            ctx,
        ).apiUrl).toBe('');
    });

    test('GENERATION_CONFIG_KEYS includes connection/url/style_references and deep-clones style_references across presets', () => {
        expect(GENERATION_CONFIG_KEYS).toEqual(expect.arrayContaining([
            'connection_profile',
            'novel_url',
            'chat_image_url',
            'style_references',
        ]));

        const sd = {
            source: 'novel',
            model: 'nai-diffusion-4-5-full',
            connection_profile: '',
            novel_url: 'https://nai-mirror.example',
            chat_image_url: '',
            style_references: [{ imagePath: '/user/images/_style_references/s1.png', strength: 0.6 }],
        };
        const bucket = normalizeGenerationPresets(undefined, { currentConfig: pickGenerationConfig(sd), now: 1000 });
        const second = createGenerationPreset(bucket, {
            name: 'Alt Style',
            config: pickGenerationConfig(sd),
            now: 1001,
        });

        sd.style_references[0].strength = 0.2;
        expect(bucket.presets[0].config.style_references[0].strength).toBe(0.6);
        expect(second.config.style_references[0].strength).toBe(0.6);

        const targetSd = { style_references: [] };
        applyGenerationConfig(targetSd, second.config);
        targetSd.style_references[0].strength = 0.95;
        expect(second.config.style_references[0].strength).toBe(0.6);
    });

    test('validateBoundProfileForModelRefresh validates static-list sources on model refresh and prepareGenerationExtraOptions honors preset width/height and rejects Comfy RunPod references', () => {
        const ctx = { connectionProfiles: { list: () => sampleProfiles } };
        for (const source of ['google', 'openai', 'xai', 'zai']) {
            expect(() => validateBoundProfileForModelRefresh(
                { source, connection_profile: 'Deleted Static Profile' },
                ctx,
            )).toThrow(/Deleted Static Profile/);
        }

        const { extraOptions } = prepareGenerationExtraOptions(
            { source: 'openai', model: 'gpt-image-1', width: 512, height: 512 },
            { aspectRatio: '16:9' },
        );
        // 512*512 = 262,144 area -> 16:9 aligned to 64 is ~704x384 (strictly below 1024x1024's 1344x768)
        expect(extraOptions.width).toBeLessThan(1000);
        expect(extraOptions.height).toBeLessThan(600);

        expect(() => prepareGenerationExtraOptions(
            { source: 'comfy', comfy_type: 'runpod_serverless', model: 'flux' },
            { references: [{ imagePath: '/user/images/_references/a.png', role: 'character' }] },
        )).toThrow(/does not support character reference images/i);
    });

    test('GENERATION_CONFIG_KEYS includes reference switches and normalize/apply prevent legacy preset state leakage', () => {
        expect(CHARACTER_REFERENCE_MODES).toEqual(['text_only', 'image_only', 'text_and_image']);
        expect(GENERATION_CONFIG_KEYS).toEqual(expect.arrayContaining([
            'character_reference_enabled',
            'character_reference_mode',
            'style_references_enabled',
            'img2img_enabled',
        ]));

        expect(normalizeReferenceSettings(undefined)).toEqual({
            character_reference_enabled: false,
            character_reference_mode: 'text_only',
            style_references_enabled: false,
            img2img_enabled: false,
        });
        expect(normalizeReferenceSettings({
            character_reference_enabled: 1,
            character_reference_mode: 'invalid_mode',
            style_references: [{ imagePath: '/user/images/_style_references/v1.png', strength: 0.6 }],
            img2img_enabled: true,
        })).toEqual({
            character_reference_enabled: true,
            character_reference_mode: 'text_only',
            style_references_enabled: true,
            img2img_enabled: true,
        });
        expect(normalizeReferenceSettings({
            style_references: [{ imagePath: '/user/images/_style_references/v1.png', strength: 0.6 }],
            style_references_enabled: false,
        }).style_references_enabled).toBe(false);

        const legacyWithStyle = normalizeGenerationPreset({
            id: 'gp_legacy_style',
            name: 'Legacy With Style',
            config: {
                source: 'novel',
                model: 'nai-diffusion-4-5-full',
                style_references: [{ imagePath: '/user/images/_style_references/s1.png', strength: 0.6 }],
            },
        }, 1000);
        expect(legacyWithStyle.config).toMatchObject({
            character_reference_enabled: false,
            character_reference_mode: 'text_only',
            style_references_enabled: true,
            img2img_enabled: false,
        });

        const legacyEmptyStyle = normalizeGenerationPreset({
            id: 'gp_legacy_empty',
            name: 'Legacy Empty Style',
            config: {
                source: 'novel',
                model: 'nai-diffusion-4-5-full',
                style_references: [],
            },
        }, 1000);
        expect(legacyEmptyStyle.config).toMatchObject({
            character_reference_enabled: false,
            character_reference_mode: 'text_only',
            style_references_enabled: false,
            img2img_enabled: false,
        });

        const sd = {
            source: 'google',
            model: 'gemini-3-pro-image',
            character_reference_enabled: true,
            character_reference_mode: 'text_and_image',
            style_references_enabled: true,
            img2img_enabled: true,
        };
        applyGenerationConfig(sd, { source: 'pollinations', model: 'flux' });
        expect(sd).toMatchObject({
            source: 'pollinations',
            model: 'flux',
            character_reference_enabled: false,
            character_reference_mode: 'text_only',
            style_references_enabled: false,
            img2img_enabled: false,
        });
    });

    test('resolveSdVertexAiFields uses bound Vertex AI profile fields instead of global oai_settings', () => {
        const globalOai = {
            vertexai_auth_mode: 'full',
            vertexai_region: 'europe-west4',
            vertexai_express_project_id: 'global-project',
        };
        const profiles = [
            {
                id: 'v1',
                name: 'Vertex Prod',
                mode: 'cc',
                api: 'vertexai',
                'api-url': 'asia-northeast1',
                'vertexai-auth-mode': 'express',
                'vertexai-express-project-id': 'vertex-profile-proj',
                'secret-id': 'sec-v1',
            },
            {
                id: 'm1',
                name: 'MakerSuite Direct',
                mode: 'cc',
                api: 'makersuite',
                'secret-id': 'sec-m1',
            },
        ];
        const ctx = { connectionProfiles: { list: () => profiles } };

        expect(resolveSdVertexAiFields({ source: 'google', connection_profile: '' }, ctx, globalOai)).toEqual(globalOai);

        expect(resolveSdVertexAiFields({ source: 'google', connection_profile: 'Vertex Prod' }, ctx, globalOai)).toEqual({
            vertexai_auth_mode: 'express',
            vertexai_region: 'asia-northeast1',
            vertexai_express_project_id: 'vertex-profile-proj',
        });

        expect(resolveSdVertexAiFields({ source: 'google', connection_profile: 'MakerSuite Direct' }, ctx, globalOai)).toEqual({
            vertexai_auth_mode: 'express',
            vertexai_region: 'us-central1',
            vertexai_express_project_id: '',
        });
    });

    test('supports keyless custom endpoints, profile API aliases (oai, google, openai_responses), and custom/minimax/workersai bindings', () => {
        expect(CONNECTION_PROFILE_CAPABLE_SOURCES.has('custom')).toBe(true);
        expect(CONNECTION_PROFILE_CAPABLE_SOURCES.has('minimax')).toBe(true);
        expect(CONNECTION_PROFILE_CAPABLE_SOURCES.has('workersai')).toBe(true);

        const extendedProfiles = [
            {
                id: 'p-keyless-relay',
                name: 'Local OpenAI Relay',
                mode: 'cc',
                api: 'custom',
                'api-url': 'http://127.0.0.1:8000/v1',
                'secret-id': '',
            },
            {
                id: 'p-alias-oai',
                name: 'Alias OAI',
                mode: 'cc',
                api: 'oai',
                'secret-id': 'sec-oai',
            },
            {
                id: 'p-alias-google',
                name: 'Alias Google',
                mode: 'cc',
                api: 'google',
                'base-url': 'https://google-gateway.example',
                'secret-id': '',
            },
            {
                id: 'p-responses',
                name: 'Responses Gateway',
                mode: 'cc',
                api: 'openai_responses',
                'api-url': 'https://responses.example/v1',
                'secret-id': '',
            },
            {
                id: 'p-minimax',
                name: 'MiniMax CN',
                mode: 'cc',
                api: 'minimax',
                'api-url': 'cn',
                'secret-id': 'sec-mm',
            },
            {
                id: 'p-minimax-global',
                name: 'MiniMax Global',
                mode: 'cc',
                api: 'minimax',
                'api-url': 'global',
                'secret-id': 'sec-mm-g',
            },
            {
                id: 'p-workers',
                name: 'Workers Prod',
                mode: 'cc',
                api: 'workers_ai',
                'secret-id': 'sec-cf',
                'workers-ai-account-id': 'acct-from-profile',
            },
        ];
        const ctx = { connectionProfiles: { list: () => extendedProfiles } };

        expect(resolveSdConnectionBinding({ source: 'openai', connection_profile: 'Local OpenAI Relay' }, ctx)).toMatchObject({
            mode: 'profile',
            secretId: '',
            apiUrl: 'http://127.0.0.1:8000/v1',
        });
        expect(resolveSdConnectionBinding({ source: 'custom', connection_profile: 'Local OpenAI Relay' }, ctx)).toMatchObject({
            mode: 'profile',
            secretId: '',
            apiUrl: 'http://127.0.0.1:8000/v1',
        });
        expect(resolveSdConnectionBinding({ source: 'openai', connection_profile: 'Alias OAI' }, ctx).secretId).toBe('sec-oai');
        expect(resolveSdConnectionBinding({ source: 'google', connection_profile: 'Alias Google' }, ctx)).toMatchObject({
            mode: 'profile',
            googleApi: 'makersuite',
            apiUrl: 'https://google-gateway.example',
            secretId: '',
        });
        expect(resolveSdConnectionBinding({ source: 'openai', connection_profile: 'Responses Gateway' }, ctx)).toMatchObject({
            mode: 'profile',
            apiUrl: 'https://responses.example/v1',
            secretId: '',
        });
        expect(resolveSdConnectionBinding({ source: 'minimax', connection_profile: 'MiniMax CN' }, ctx).secretId).toBe('sec-mm');
        expect(resolveSdMinimaxEndpoint({ source: 'minimax', connection_profile: 'MiniMax CN', minimax_endpoint: 'global' }, ctx)).toBe('cn');
        expect(resolveSdMinimaxEndpoint({ source: 'minimax', connection_profile: 'MiniMax Global', minimax_endpoint: 'cn' }, ctx)).toBe('global');
        expect(resolveSdMinimaxEndpoint({ source: 'minimax', connection_profile: '', minimax_endpoint: 'cn' }, ctx)).toBe('cn');
        expect(resolveSdMinimaxEndpoint({ source: 'minimax', connection_profile: '', minimax_endpoint: 'global' }, ctx)).toBe('global');
        expect(resolveSdConnectionBinding({ source: 'workersai', connection_profile: 'Workers Prod' }, ctx).secretId).toBe('sec-cf');
        expect(resolveSdWorkersAiAccountId(
            { source: 'workersai', connection_profile: 'Workers Prod' },
            ctx,
            { workers_ai_account_id: '' },
        )).toBe('acct-from-profile');
    });

    test('buildSdBindingTransportFields sets strict_secret_id: true for non-legacy profiles (including keyless) and omits it for direct and legacy reverse_proxy modes', () => {
        const profiles = [
            ...sampleProfiles,
            {
                id: 'p-keyless-custom',
                name: 'Keyless Gateway',
                mode: 'cc',
                api: 'custom',
                'api-url': 'https://keyless-gw.example/v1',
                'secret-id': '',
            },
            {
                id: 'p-legacy-proxy',
                name: 'Legacy Proxy',
                mode: 'cc',
                api: 'openai',
                'proxy-url': 'https://legacy-proxy.example/v1',
                'proxy-password': 'pw-1',
            },
        ];
        const ctx = { connectionProfiles: { list: () => profiles } };

        const directBinding = resolveSdConnectionBinding({ source: 'openai', connection_profile: '' }, ctx);
        expect(buildSdBindingTransportFields(directBinding)).toEqual({
            api_url: undefined,
            reverse_proxy: undefined,
            proxy_password: undefined,
            secret_id: undefined,
            strict_secret_id: undefined,
            network_proxy: undefined,
        });

        const keyedProfileBinding = resolveSdConnectionBinding({ source: 'google', connection_profile: 'Gemini Proxy' }, ctx);
        expect(buildSdBindingTransportFields(keyedProfileBinding)).toEqual({
            api_url: 'https://gemini.proxy.example',
            reverse_proxy: undefined,
            proxy_password: undefined,
            secret_id: 'sec-gemini-1',
            strict_secret_id: true,
            network_proxy: 'http://127.0.0.1:7890',
        });

        const keylessProfileBinding = resolveSdConnectionBinding({ source: 'openai', connection_profile: 'Keyless Gateway' }, ctx);
        expect(buildSdBindingTransportFields(keylessProfileBinding)).toEqual({
            api_url: 'https://keyless-gw.example/v1',
            reverse_proxy: undefined,
            proxy_password: undefined,
            secret_id: undefined,
            strict_secret_id: true,
            network_proxy: undefined,
        });

        const pollinationsFreeBinding = resolveSdConnectionBinding({ source: 'pollinations', connection_profile: 'Pollinations Free' }, ctx);
        expect(buildSdBindingTransportFields(pollinationsFreeBinding)).toEqual({
            api_url: undefined,
            reverse_proxy: undefined,
            proxy_password: undefined,
            secret_id: undefined,
            strict_secret_id: true,
            network_proxy: undefined,
        });

        const legacyProxyBinding = resolveSdConnectionBinding({ source: 'openai', connection_profile: 'Legacy Proxy' }, ctx);
        expect(buildSdBindingTransportFields(legacyProxyBinding)).toEqual({
            api_url: undefined,
            reverse_proxy: 'https://legacy-proxy.example/v1',
            proxy_password: 'pw-1',
            secret_id: undefined,
            strict_secret_id: undefined,
            network_proxy: undefined,
        });
    });

    test('resolves v1 custom-connection snapshot custom_url and reference/legacy-custom/none/unbound credentials including non-custom vault buckets', () => {
        const referenceBuckets = [
            ['claude', 'api_key_claude', 'sec-claude-ref'],
            ['ai21', 'api_key_ai21', 'sec-ai21-ref'],
            ['cohere', 'api_key_cohere', 'sec-cohere-ref'],
            ['azure_openai', 'api_key_azure_openai', 'sec-azure-ref'],
            ['workers_ai', 'api_key_workers_ai', 'sec-workers-ref'],
        ];

        const customProfiles = [
            ...referenceBuckets.map(([slug, key, secId]) => ({
                id: `p-ref-${slug}`,
                name: `Custom Ref ${slug}`,
                mode: 'cc',
                api: 'custom',
                // Connection Manager deletes top-level secret-id for non-api_key_custom references;
                // top-level api-url may also be stale or absent.
                'api-url': 'https://stale-top-level.example/v1',
                'custom-connection': {
                    version: 1,
                    provider: { id: `ext:${slug}`, label: `Ext ${slug}` },
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: true },
                    credential: {
                        mode: 'reference',
                        key,
                        id: secId,
                        endpoint: `https://${slug}.gateway.example/v1`,
                    },
                    settings: {
                        custom_url: `https://${slug}.gateway.example/v1`,
                        custom_model: `img-${slug}`,
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
            })),
            {
                id: 'p-legacy-custom-snap',
                name: 'Snapshot Legacy Custom',
                mode: 'cc',
                api: 'custom',
                'secret-id': 'sec-legacy-top',
                'custom-connection': {
                    version: 1,
                    provider: null,
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: false },
                    credential: { mode: 'legacy-custom', id: 'sec-legacy-snap' },
                    settings: {
                        custom_url: 'https://legacy-snap.example/v1',
                        custom_model: 'm1',
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
            },
            {
                id: 'p-legacy-custom-top-fallback',
                name: 'Snapshot Empty Url And Top Secret Fallback',
                mode: 'cc',
                api: 'custom',
                'api-url': 'https://fallback-api-url.example/v1',
                'secret-id': 'sec-top-only',
                'custom-connection': {
                    version: 1,
                    provider: null,
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: false },
                    credential: { mode: 'legacy-custom', id: null },
                    settings: {
                        custom_url: '',
                        custom_model: 'm1',
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
            },
            {
                id: 'p-snap-none',
                name: 'Snapshot Auth None',
                mode: 'cc',
                api: 'custom',
                'secret-id': 'sec-stale-must-ignore',
                'custom-connection': {
                    version: 1,
                    provider: { id: 'ext:local', label: 'Local' },
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'none' },
                    credential: { mode: 'none' },
                    settings: {
                        custom_url: 'http://127.0.0.1:8188/v1',
                        custom_model: 'sdxl',
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
            },
            {
                id: 'p-snap-unbound',
                name: 'Snapshot Auth Unbound',
                mode: 'cc',
                api: 'custom',
                'secret-id': 'sec-stale-must-ignore',
                'custom-connection': {
                    version: 1,
                    provider: { id: 'ext:unapproved', label: 'Unapproved' },
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'bearer', required: false },
                    credential: { mode: 'unbound' },
                    settings: {
                        custom_url: 'https://unbound-gw.example/v1',
                        custom_model: 'flux',
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
            },
            {
                id: 'p-snap-excluded',
                name: 'Snapshot Excluded Custom',
                mode: 'cc',
                api: 'custom',
                'custom-connection': { version: 1, excluded: true },
            },
            {
                id: 'p-snap-header-auth',
                name: 'Snapshot Custom Header Auth',
                mode: 'cc',
                api: 'custom',
                'custom-connection': {
                    version: 1,
                    provider: { id: 'ext:header', label: 'Header Auth' },
                    models: { mode: 'discover', suggestions: [] },
                    auth: { mode: 'header', name: 'x-api-key', required: true },
                    credential: {
                        mode: 'reference',
                        key: 'api_key_openai',
                        id: 'sec-header-1',
                        endpoint: 'https://header-gw.example/v1',
                    },
                    settings: {
                        custom_url: 'https://header-gw.example/v1',
                        custom_model: 'img-header',
                        custom_include_headers: '',
                        custom_include_body: '',
                        custom_exclude_body: '',
                        custom_prompt_post_processing: '',
                    },
                },
            },
        ];

        const ctx = { connectionProfiles: { list: () => customProfiles } };

        for (const [slug, key, secId] of referenceBuckets) {
            for (const sdSource of ['openai', 'custom', 'chat_image']) {
                const binding = resolveSdConnectionBinding(
                    { source: sdSource, connection_profile: `Custom Ref ${slug}` },
                    ctx,
                );
                expect(binding).toEqual({
                    mode: 'profile',
                    profileName: `Custom Ref ${slug}`,
                    secretId: secId,
                    secretKey: key,
                    customAuth: { mode: 'bearer', required: true },
                    apiUrl: `https://${slug}.gateway.example/v1`,
                    reverseProxy: '',
                    proxyPassword: '',
                    networkProxy: '',
                    googleApi: '',
                });
                expect(buildSdBindingTransportFields(binding)).toEqual({
                    api_url: `https://${slug}.gateway.example/v1`,
                    reverse_proxy: undefined,
                    proxy_password: undefined,
                    secret_id: secId,
                    secret_key: key,
                    custom_auth_policy: { mode: 'bearer', required: true },
                    strict_secret_id: true,
                    network_proxy: undefined,
                });
            }
        }

        const legacySnapBinding = resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'Snapshot Legacy Custom' },
            ctx,
        );
        expect(legacySnapBinding).toMatchObject({
            mode: 'profile',
            secretId: 'sec-legacy-snap',
            customAuth: { mode: 'bearer', required: false },
            apiUrl: 'https://legacy-snap.example/v1',
        });

        const fallbackBinding = resolveSdConnectionBinding(
            { source: 'custom', connection_profile: 'Snapshot Empty Url And Top Secret Fallback' },
            ctx,
        );
        expect(fallbackBinding).toMatchObject({
            mode: 'profile',
            secretId: 'sec-top-only',
            customAuth: { mode: 'bearer', required: false },
            apiUrl: 'https://fallback-api-url.example/v1',
        });

        // auth.mode === 'none' + credential.mode === 'none' is explicitly keyless and forwards custom_auth_policy.
        const noneBinding = resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'Snapshot Auth None' },
            ctx,
        );
        expect(noneBinding).toMatchObject({
            mode: 'profile',
            secretId: '',
            customAuth: { mode: 'none' },
            apiUrl: 'http://127.0.0.1:8188/v1',
        });
        expect(buildSdBindingTransportFields(noneBinding)).toEqual({
            api_url: 'http://127.0.0.1:8188/v1',
            reverse_proxy: undefined,
            proxy_password: undefined,
            secret_id: undefined,
            custom_auth_policy: { mode: 'none' },
            strict_secret_id: true,
            network_proxy: undefined,
        });

        // Header-auth custom profile forwards auth.mode === 'header' and header name to backend.
        const headerBinding = resolveSdConnectionBinding(
            { source: 'custom', connection_profile: 'Snapshot Custom Header Auth' },
            ctx,
        );
        expect(headerBinding).toMatchObject({
            mode: 'profile',
            secretId: 'sec-header-1',
            secretKey: 'api_key_openai',
            customAuth: { mode: 'header', name: 'x-api-key', required: true },
            apiUrl: 'https://header-gw.example/v1',
        });
        expect(buildSdBindingTransportFields(headerBinding)).toMatchObject({
            secret_id: 'sec-header-1',
            secret_key: 'api_key_openai',
            custom_auth_policy: { mode: 'header', name: 'x-api-key', required: true },
            strict_secret_id: true,
        });

        // Unbound custom credentials and excluded custom connections fail fast instead of falling into allowsKeyless.
        expect(() => resolveSdConnectionBinding(
            { source: 'openai', connection_profile: 'Snapshot Auth Unbound' },
            ctx,
        )).toThrow(/no bound API key/i);

        expect(() => resolveSdConnectionBinding(
            { source: 'custom', connection_profile: 'Snapshot Excluded Custom' },
            ctx,
        )).toThrow(/excludes its Custom connection/i);
    });

    test('sd-auth honors custom_auth_policy (bearer, header, none) and strips internal custom_auth_policy before upstream dispatch', async () => {
        const {
            buildSdAuthHeaders,
            resolveSdSecret,
            stripInternalSdDispatchFields,
        } = await import('../src/luker-dispatch/providers/sd/sd-auth.js');
        const { dispatchSdCustomOpenai } = await import('../src/luker-dispatch/providers/sd/custom-openai.js');

        // 1. buildSdAuthHeaders covers bearer / header / none / default scheme
        expect(buildSdAuthHeaders({ body: { custom_auth_policy: { mode: 'bearer', required: true } } }, 'k-1'))
            .toEqual({ Authorization: 'Bearer k-1' });
        expect(buildSdAuthHeaders({ body: { custom_auth_policy: { mode: 'header', name: 'x-api-key', required: true } } }, 'k-2'))
            .toEqual({ 'x-api-key': 'k-2' });
        expect(buildSdAuthHeaders({ body: { custom_auth_policy: { mode: 'none' } } }, 'k-3'))
            .toEqual({});
        expect(() => buildSdAuthHeaders({ body: { custom_auth_policy: { mode: 'header', name: 'Cookie', required: true } } }, 'k-4'))
            .toThrow(/plain header name/i);

        // 2. resolveSdSecret short-circuits on mode: 'none' and enforces required: true even with custom api_url
        const readSpy = jest.fn(() => 'should-not-read');
        expect(resolveSdSecret(
            { body: { custom_auth_policy: { mode: 'none' } }, secrets: { read: readSpy } },
            ['api_key_custom'],
            { allowEmpty: false },
        )).toBe('');
        expect(readSpy).not.toHaveBeenCalled();

        expect(() => resolveSdSecret(
            {
                body: {
                    api_url: 'https://custom-img.example/v1',
                    strict_secret_id: true,
                    custom_auth_policy: { mode: 'header', name: 'x-api-key', required: true },
                },
                secrets: { read: jest.fn(() => '') },
            },
            ['api_key_custom'],
            { allowEmpty: true },
        )).toThrow(/missing/i);

        // 3. stripInternalSdDispatchFields strips custom_auth_policy alongside other internal fields
        expect(stripInternalSdDispatchFields({
            prompt: 'a cat',
            model: 'flux',
            secret_id: 'sec-1',
            secret_key: 'api_key_openai',
            strict_secret_id: true,
            custom_auth_policy: { mode: 'header', name: 'x-api-key', required: true },
        })).toEqual({
            prompt: 'a cat',
            model: 'flux',
        });

        // 4. End-to-end dispatchSdCustomOpenai sends custom header auth and omits custom_auth_policy from upstream body
        const fetchCalls = [];
        const emitted = [];
        await dispatchSdCustomOpenai({
            body: {
                api_url: 'https://header-img.example/v1',
                model: 'img-1',
                prompt: 'sunset',
                secret_id: 'sec-hdr',
                secret_key: 'api_key_openai',
                strict_secret_id: true,
                custom_auth_policy: { mode: 'header', name: 'x-api-key', required: true },
            },
            secrets: { read: () => 'sk-header-secret' },
            signal: new AbortController().signal,
            inspection: {
                startImage: () => {},
                attach: () => {},
                completeImage: () => {},
                failImage: () => {},
            },
            fetch: async (url, init) => {
                fetchCalls.push({ url, init });
                return new Response(JSON.stringify({
                    data: [{ b64_json: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }],
                }), { status: 200, headers: { 'content-type': 'application/json' } });
            },
            emit: {
                head: (v) => emitted.push(['head', v]),
                chunk: (v) => emitted.push(['chunk', v]),
                end: () => emitted.push(['end']),
                error: (e) => emitted.push(['error', e]),
            },
        });
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0].init.headers).toEqual({
            'Content-Type': 'application/json',
            'x-api-key': 'sk-header-secret',
        });
        const sentBody = JSON.parse(fetchCalls[0].init.body);
        expect(sentBody).toEqual({ model: 'img-1', prompt: 'sunset' });
        expect(emitted.some(([k]) => k === 'error')).toBe(false);
    });

    test('resolveSdSecret honors allowlisted chat secret_key with explicit secret_id while ignoring arbitrary keys and preserving fallback scope', async () => {
        const { resolveSdSecret } = await import('../src/luker-dispatch/providers/sd/sd-auth.js');
        const { SecretManager } = await import('../src/secrets/manager.js');

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-sd-custom-key-'));
        try {
            const directories = { root: tmpDir, backups: path.join(tmpDir, 'backups') };
            fs.mkdirSync(directories.backups, { recursive: true });
            const manager = new SecretManager(directories);

            const openaiId = manager.writeSecret('api_key_openai', 'sk-openai-777', 'OpenAI Image Key');
            const extKeyName = 'ext:custom-img.token';
            const extId = manager.writeSecret(extKeyName, 'sk-ext-custom-777', 'Ext Image Key');
            const customId = manager.writeSecret('api_key_custom', 'sk-global-custom-111', 'Global Custom');

            // Explicit secret_id + allowlisted chat candidate secret_key resolves that exact bucket entry
            const resolved = resolveSdSecret(
                {
                    user: { directories },
                    body: {
                        secret_id: openaiId,
                        secret_key: 'api_key_openai',
                        strict_secret_id: true,
                    },
                },
                ['api_key_custom_openai_sd'],
                { allowEmpty: false },
            );
            expect(resolved).toBe('sk-openai-777');

            // Non-allowlisted custom secret_key values are ignored and cannot probe arbitrary buckets
            expect(() => resolveSdSecret(
                {
                    user: { directories },
                    body: {
                        secret_id: extId,
                        secret_key: extKeyName,
                        strict_secret_id: true,
                    },
                },
                ['api_key_custom_openai_sd'],
                { allowEmpty: false },
            )).toThrow(/not found/i);

            // Unsafe secret_key values are ignored and do not override primary lookup
            const resolvedWithBadKey = resolveSdSecret(
                {
                    user: { directories },
                    body: {
                        secret_id: customId,
                        secret_key: '__proto__',
                        strict_secret_id: true,
                    },
                },
                ['api_key_custom'],
                { allowEmpty: false },
            );
            expect(resolvedWithBadKey).toBe('sk-global-custom-111');

            // Without explicit secret_id, body.secret_key does not override primary lookup
            const resolvedWithoutId = resolveSdSecret(
                {
                    user: { directories },
                    body: {
                        secret_key: 'api_key_openai',
                    },
                },
                ['api_key_custom_openai_sd'],
                { allowEmpty: true },
            );
            expect(resolvedWithoutId).toBe('');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
