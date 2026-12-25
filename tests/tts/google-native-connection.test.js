import { describe, test, expect } from '@jest/globals';
import {
    extractEndpointHost,
    isMakerSuiteConnectionProfile,
    listGoogleNativeTtsConnectionProfiles,
    resolveGoogleNativeTtsConnection,
    resolveGoogleNativeTtsVertexFields,
} from '../../public/scripts/extensions/tts/google-native-connection.js';

describe('google-native-connection', () => {
    const sampleProfiles = [
        {
            name: 'Zeta Direct',
            mode: 'cc',
            api: 'makersuite',
            'secret-id': 'sec-zeta',
        },
        {
            name: 'Alpha BaseUrl',
            mode: 'cc',
            api: 'makersuite',
            'base-url': 'https://gemini.proxy.example/v1beta?token=should-not-leak',
            'secret-id': 'sec-alpha',
        },
        {
            name: 'Beta Google Alias',
            mode: 'cc',
            api: 'google',
            'secret-id': 'sec-beta',
        },
        {
            name: 'Legacy Proxy Preset',
            mode: 'cc',
            api: 'makersuite',
            proxy: 'Corp Proxy',
        },
        {
            name: 'Legacy Proxy Snapshot',
            mode: 'cc',
            api: 'makersuite',
            'proxy-url': 'https://legacy.example/custom',
            'proxy-password': 'legacy-secret-password',
        },
        {
            name: 'Keyless Custom Gateway',
            mode: 'cc',
            api: 'makersuite',
            'base-url': 'https://gateway.local:8443/gemini',
            'secret-id': '',
        },
        {
            name: 'Direct Keyless Broken',
            mode: 'cc',
            api: 'makersuite',
            'secret-id': '',
        },
        {
            name: 'OpenRouter Main',
            mode: 'cc',
            api: 'openrouter',
            'secret-id': 'sec-or',
        },
        {
            name: 'Embedding Profile',
            mode: 'embed',
            api: 'makersuite',
            'secret-id': 'sec-embed',
        },
    ];

    const sampleProxies = [
        {
            name: 'Corp Proxy',
            url: 'https://user:pass@corp-proxy.example/v1',
            password: 'preset-password',
        },
    ];

    test('lists only chat-completion MakerSuite profiles sorted by name', () => {
        const listed = listGoogleNativeTtsConnectionProfiles(sampleProfiles);
        expect(listed.map(p => p.name)).toEqual([
            'Alpha BaseUrl',
            'Beta Google Alias',
            'Direct Keyless Broken',
            'Keyless Custom Gateway',
            'Legacy Proxy Preset',
            'Legacy Proxy Snapshot',
            'Zeta Direct',
        ]);
        expect(isMakerSuiteConnectionProfile({ mode: 'cc', api: 'makersuite' })).toBe(true);
        expect(isMakerSuiteConnectionProfile({ mode: 'cc', api: 'google' })).toBe(true);
        expect(isMakerSuiteConnectionProfile({ mode: 'embed', api: 'makersuite' })).toBe(false);
        expect(isMakerSuiteConnectionProfile({ mode: 'cc', api: 'vertexai' })).toBe(false);
    });

    test('extractEndpointHost returns only hostname and never leaks paths, queries, or credentials', () => {
        expect(extractEndpointHost('')).toBe('');
        expect(extractEndpointHost('https://user:secret@proxy.example:8443/v1beta?key=abc')).toBe('proxy.example');
        expect(extractEndpointHost('not-a-valid-url')).toBe('configured');
    });

    test('follows global connection when no profile is selected and avoids cross-source base_url bleed', () => {
        const claudeGlobal = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: sampleProfiles,
            oaiSettings: {
                chat_completion_source: 'claude',
                base_url: 'https://claude-relay.example/v1',
                reverse_proxy: '',
                proxy_password: '',
            },
        });
        expect(claudeGlobal).toEqual({
            mode: 'global',
            profileName: '',
            hasBoundSecret: false,
            endpointHost: '',
            requestFields: {
                reverse_proxy: '',
                proxy_password: '',
                base_url: '',
                secret_id: '',
                strict_secret_id: false,
            },
        });

        const makersuiteGlobal = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: sampleProfiles,
            oaiSettings: {
                chat_completion_source: 'makersuite',
                base_url: 'https://direct-global.example/v1beta',
                reverse_proxy: '',
                proxy_password: '',
            },
        });
        expect(makersuiteGlobal.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: 'https://direct-global.example/v1beta',
            secret_id: '',
            strict_secret_id: false,
        });

        const foreignProxyGlobal = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: sampleProfiles,
            oaiSettings: {
                chat_completion_source: 'openai',
                reverse_proxy: 'https://openai-proxy.example',
                proxy_password: 'openai-secret-password',
            },
        });
        expect(foreignProxyGlobal.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: '',
            secret_id: '',
            strict_secret_id: false,
        });

        const matchingMakerSuiteProxyGlobal = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: sampleProfiles,
            oaiSettings: {
                chat_completion_source: 'makersuite',
                reverse_proxy: 'https://gemini-proxy.example',
                proxy_password: 'gemini-pw',
            },
        });
        expect(matchingMakerSuiteProxyGlobal.requestFields).toEqual({
            reverse_proxy: 'https://gemini-proxy.example',
            proxy_password: 'gemini-pw',
            base_url: '',
            secret_id: '',
            strict_secret_id: false,
        });

        const matchingVertexGlobal = resolveGoogleNativeTtsConnection({
            profileName: '',
            apiType: 'vertexai',
            profiles: sampleProfiles,
            oaiSettings: {
                chat_completion_source: 'vertexai',
                reverse_proxy: 'https://vertex-proxy.example',
                proxy_password: 'vertex-pw',
            },
        });
        expect(matchingVertexGlobal.requestFields).toEqual({
            reverse_proxy: 'https://vertex-proxy.example',
            proxy_password: 'vertex-pw',
            base_url: '',
            secret_id: '',
            strict_secret_id: false,
        });
    });

    test('global mode forwards active matching profile secret_id with strict_secret_id=true when non-proxied', () => {
        const profilesWithIds = [
            { id: 'p-ms', name: 'MakerSuite Main', mode: 'cc', api: 'makersuite', 'secret-id': 'sec-ms-active' },
            { id: 'p-oai', name: 'OpenAI Main', mode: 'cc', api: 'openai', 'secret-id': 'sec-oai-active' },
        ];

        const matched = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: profilesWithIds,
            selectedProfile: 'p-ms',
            oaiSettings: {
                chat_completion_source: 'makersuite',
                base_url: 'https://gemini-gw.example/v1beta',
                reverse_proxy: '',
                proxy_password: '',
            },
        });
        expect(matched.hasBoundSecret).toBe(true);
        expect(matched.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: 'https://gemini-gw.example/v1beta',
            secret_id: 'sec-ms-active',
            strict_secret_id: true,
        });

        const mismatched = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: profilesWithIds,
            selectedProfile: 'p-oai',
            oaiSettings: {
                chat_completion_source: 'openai',
                base_url: 'https://oai-gw.example/v1',
                reverse_proxy: '',
                proxy_password: '',
            },
        });
        expect(mismatched.hasBoundSecret).toBe(false);
        expect(mismatched.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: '',
            secret_id: '',
            strict_secret_id: false,
        });

        // Active keyless custom-URL MakerSuite profile must set strict_secret_id=true in global mode to block global key leakage.
        const keylessProfiles = [
            {
                id: 'p-ms-keyless',
                name: 'Keyless MakerSuite GW',
                mode: 'cc',
                api: 'makersuite',
                'base-url': 'https://gemini-keyless-gw.example/v1beta',
                'secret-id': '',
            },
        ];
        const keylessGlobal = resolveGoogleNativeTtsConnection({
            profileName: '',
            profiles: keylessProfiles,
            selectedProfile: 'p-ms-keyless',
            oaiSettings: {
                chat_completion_source: 'makersuite',
                base_url: 'https://gemini-keyless-gw.example/v1beta',
                reverse_proxy: '',
                proxy_password: '',
            },
        });
        expect(keylessGlobal.hasBoundSecret).toBe(false);
        expect(keylessGlobal.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: 'https://gemini-keyless-gw.example/v1beta',
            secret_id: '',
            strict_secret_id: true,
        });
    });

    test('resolveGoogleNativeTtsVertexFields reads bound profile vertexai-* fields instead of global oai_settings', () => {
        const globalOai = {
            vertexai_auth_mode: 'full',
            vertexai_region: 'europe-west4',
            vertexai_express_project_id: 'global-proj',
        };
        const profiles = [
            {
                name: 'Vertex Bound',
                mode: 'cc',
                api: 'vertexai',
                'api-url': 'asia-northeast1',
                'vertexai-auth-mode': 'express',
                'vertexai-express-project-id': 'profile-proj',
            },
            {
                name: 'MakerSuite Bound',
                mode: 'cc',
                api: 'makersuite',
                'secret-id': 'sec-ms',
            },
        ];

        expect(resolveGoogleNativeTtsVertexFields({
            profileName: '',
            profiles,
            oaiSettings: globalOai,
        })).toEqual(globalOai);

        expect(resolveGoogleNativeTtsVertexFields({
            profileName: 'Vertex Bound',
            profiles,
            oaiSettings: globalOai,
        })).toEqual({
            vertexai_auth_mode: 'express',
            vertexai_region: 'asia-northeast1',
            vertexai_express_project_id: 'profile-proj',
        });

        expect(resolveGoogleNativeTtsVertexFields({
            profileName: 'MakerSuite Bound',
            profiles,
            oaiSettings: globalOai,
        })).toEqual({
            vertexai_auth_mode: 'express',
            vertexai_region: 'us-central1',
            vertexai_express_project_id: '',
        });
    });

    test('resolves modern base-url + secret-id profile and reports hostname only', () => {
        const resolved = resolveGoogleNativeTtsConnection({
            profileName: 'Alpha BaseUrl',
            profiles: sampleProfiles,
            proxies: sampleProxies,
        });
        expect(resolved).toEqual({
            mode: 'profile',
            profileName: 'Alpha BaseUrl',
            hasBoundSecret: true,
            endpointHost: 'gemini.proxy.example',
            requestFields: {
                reverse_proxy: '',
                proxy_password: '',
                base_url: 'https://gemini.proxy.example/v1beta?token=should-not-leak',
                secret_id: 'sec-alpha',
                strict_secret_id: true,
            },
        });
    });

    test('resolves direct profile and google alias with empty endpointHost and strict_secret_id', () => {
        const resolved = resolveGoogleNativeTtsConnection({
            profileName: 'Beta Google Alias',
            profiles: sampleProfiles,
        });
        expect(resolved.hasBoundSecret).toBe(true);
        expect(resolved.endpointHost).toBe('');
        expect(resolved.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: '',
            secret_id: 'sec-beta',
            strict_secret_id: true,
        });
    });

    test('resolves legacy proxy preset and snapshot profiles', () => {
        const fromPreset = resolveGoogleNativeTtsConnection({
            profileName: 'Legacy Proxy Preset',
            profiles: sampleProfiles,
            proxies: sampleProxies,
        });
        expect(fromPreset.hasBoundSecret).toBe(true);
        expect(fromPreset.endpointHost).toBe('corp-proxy.example');
        expect(fromPreset.requestFields).toEqual({
            reverse_proxy: 'https://user:pass@corp-proxy.example/v1',
            proxy_password: 'preset-password',
            base_url: '',
            secret_id: '',
            strict_secret_id: true,
        });

        const fromSnapshot = resolveGoogleNativeTtsConnection({
            profileName: 'Legacy Proxy Snapshot',
            profiles: sampleProfiles,
            proxies: sampleProxies,
        });
        expect(fromSnapshot.hasBoundSecret).toBe(true);
        expect(fromSnapshot.endpointHost).toBe('legacy.example');
        expect(fromSnapshot.requestFields).toEqual({
            reverse_proxy: 'https://legacy.example/custom',
            proxy_password: 'legacy-secret-password',
            base_url: '',
            secret_id: '',
            strict_secret_id: true,
        });

        const withNoneSentinelAndResidualSecret = resolveGoogleNativeTtsConnection({
            profileName: 'None Sentinel Proxy',
            profiles: [
                {
                    name: 'None Sentinel Proxy',
                    mode: 'cc',
                    api: 'makersuite',
                    proxy: 'None',
                    'proxy-url': 'https://inline-tts-proxy.example/v1beta',
                    'proxy-password': 'inline-tts-password',
                    'base-url': 'https://stale-base.example/v1beta',
                    'secret-id': 'sec-official-must-not-leak',
                },
            ],
            proxies: [
                { name: 'None', url: '', password: '' },
                ...sampleProxies,
            ],
        });
        expect(withNoneSentinelAndResidualSecret.hasBoundSecret).toBe(true);
        expect(withNoneSentinelAndResidualSecret.endpointHost).toBe('inline-tts-proxy.example');
        expect(withNoneSentinelAndResidualSecret.requestFields).toEqual({
            reverse_proxy: 'https://inline-tts-proxy.example/v1beta',
            proxy_password: 'inline-tts-password',
            base_url: '',
            secret_id: '',
            strict_secret_id: true,
        });
    });

    test('allows keyless custom gateway profile with strict_secret_id enabled', () => {
        const resolved = resolveGoogleNativeTtsConnection({
            profileName: 'Keyless Custom Gateway',
            profiles: sampleProfiles,
        });
        expect(resolved.hasBoundSecret).toBe(false);
        expect(resolved.endpointHost).toBe('gateway.local');
        expect(resolved.requestFields).toEqual({
            reverse_proxy: '',
            proxy_password: '',
            base_url: 'https://gateway.local:8443/gemini',
            secret_id: '',
            strict_secret_id: true,
        });
    });

    test('throws explicit typed errors when profile is missing, incompatible, or keyless direct', () => {
        expect(() => resolveGoogleNativeTtsConnection({
            profileName: 'Deleted Profile',
            profiles: sampleProfiles,
        })).toThrow(expect.objectContaining({ code: 'profile_not_found', profileName: 'Deleted Profile' }));

        expect(() => resolveGoogleNativeTtsConnection({
            profileName: 'OpenRouter Main',
            profiles: sampleProfiles,
        })).toThrow(expect.objectContaining({ code: 'profile_incompatible', profileName: 'OpenRouter Main' }));

        expect(() => resolveGoogleNativeTtsConnection({
            profileName: 'Embedding Profile',
            profiles: sampleProfiles,
        })).toThrow(expect.objectContaining({ code: 'profile_incompatible', profileName: 'Embedding Profile' }));

        expect(() => resolveGoogleNativeTtsConnection({
            profileName: 'Direct Keyless Broken',
            profiles: sampleProfiles,
        })).toThrow(expect.objectContaining({ code: 'profile_missing_secret', profileName: 'Direct Keyless Broken' }));
    });
});
