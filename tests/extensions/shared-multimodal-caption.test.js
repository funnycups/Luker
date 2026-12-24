// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, jest, test } from '@jest/globals';

const settings = {
    caption: {
        multimodal_api: 'openai',
        multimodal_model: 'gpt-4o-mini',
        allow_reverse_proxy: true,
        alt_endpoint_enabled: false,
        alt_endpoint_url: '',
    },
    connectionManager: {
        selectedProfile: null,
        profiles: [],
    },
};

const oaiSettings = {
    chat_completion_source: 'openai',
    reverse_proxy: '',
    proxy_password: '',
    base_url: '',
    vertexai_auth_mode: 'express',
    vertexai_region: 'us-central1',
    vertexai_express_project_id: '',
    zai_endpoint: 'common',
    pollinations_endpoint: 'authenticated',
    workers_ai_account_id: '',
};

import { SCRIPT_EXPORT_NAMES } from '../bookmarks/_mocks/script-exports.js';

const secretState = {
    api_key_openai: true,
};

jest.unstable_mockModule('../../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map((name) => [name, () => {}])),
    CONNECT_API_MAP: {},
    createModelIcon: () => '',
    event_types: {},
    eventSource: { on: () => {}, emit: async () => {} },
    extension_prompt_types: {},
    extension_prompt_roles: {},
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    substituteParams: (s) => s,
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
    oai_settings: oaiSettings,
    proxies: [],
    isCustomConnectionTransition: () => false,
    ZAI_ENDPOINT: { COMMON: 'common' },
    POLLINATIONS_ENDPOINT: { AUTHENTICATED: 'authenticated' },
}));
jest.unstable_mockModule('../../public/scripts/preset-manager.js', () => ({
    getPresetManager: () => null,
}));
jest.unstable_mockModule('../../public/scripts/secrets.js', () => ({
    SECRET_KEYS: {
        OPENAI: 'api_key_openai',
        OPENROUTER: 'api_key_openrouter',
        CLAUDE: 'api_key_claude',
        GROQ: 'api_key_groq',
        MAKERSUITE: 'api_key_makersuite',
        VERTEXAI: 'api_key_vertexai',
        VERTEXAI_SERVICE_ACCOUNT: 'api_key_vertexai_sa',
        MISTRALAI: 'api_key_mistralai',
        MOONSHOT: 'api_key_moonshot',
        ZAI: 'api_key_zai',
        COHERE: 'api_key_cohere',
        AIMLAPI: 'api_key_aimlapi',
        NANOGPT: 'api_key_nanogpt',
        ELECTRONHUB: 'api_key_electronhub',
        CHUTES: 'api_key_chutes',
        POLLINATIONS: 'api_key_pollinations',
        WORKERS_AI: 'api_key_workers_ai',
        CUSTOM: 'api_key_custom',
    },
    secret_state: secretState,
}));
jest.unstable_mockModule('../../public/scripts/textgen-settings.js', () => ({
    textgen_types: {},
    textgenerationwebui_settings: { server_urls: {} },
}));
jest.unstable_mockModule('../../public/scripts/tokenizers.js', () => ({
    getTokenCountAsync: async () => 1,
}));
jest.unstable_mockModule('../../public/scripts/utils.js', () => ({
    createThumbnail: async (s) => s,
    isValidUrl: (value) => {
        try {
            new URL(value);
            return true;
        } catch {
            return false;
        }
    },
}));
jest.unstable_mockModule('../../public/scripts/extensions/connection-manager/request-throttler.js', () => ({
    acquire: async () => {},
}));

const { getMultimodalCaption } = await import('../../public/scripts/extensions/shared.js');

const SAMPLE_IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

describe('getMultimodalCaption endpoint validation', () => {
    /** @type {jest.Mock} */
    let fetchMock;

    beforeEach(() => {
        settings.caption.multimodal_api = 'openai';
        settings.caption.multimodal_model = 'gpt-4o-mini';
        settings.caption.allow_reverse_proxy = true;
        settings.connectionManager.selectedProfile = null;
        settings.connectionManager.profiles = [];
        oaiSettings.chat_completion_source = 'openai';
        oaiSettings.reverse_proxy = '';
        oaiSettings.proxy_password = '';
        oaiSettings.base_url = '';
        secretState.api_key_openai = true;
        delete secretState.api_key_claude;
        delete secretState.api_key_makersuite;
        delete secretState.api_key_mistralai;
        delete secretState.api_key_moonshot;
        delete secretState.api_key_zai;
        delete secretState.api_key_openrouter;
        delete secretState.api_key_groq;
        delete secretState.api_key_cohere;
        delete secretState.api_key_workers_ai;
        delete secretState.api_key_custom;
        oaiSettings.custom_url = '';
        oaiSettings.custom_model = '';
        oaiSettings.custom_include_headers = '';
        oaiSettings.custom_include_body = '';
        oaiSettings.custom_exclude_body = '';
        delete oaiSettings.custom_provider_state;
        oaiSettings.workers_ai_account_id = '';

        fetchMock = jest.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({ caption: 'A scenic sunset.' }),
        }));
        globalThis.fetch = fetchMock;
    });

    test('valid reverse_proxy sends reverse_proxy and proxy_password and omits base_url', async () => {
        oaiSettings.reverse_proxy = 'https://proxy.example/v1';
        oaiSettings.proxy_password = 'proxy-secret';
        oaiSettings.base_url = 'https://base.example/v1';

        const caption = await getMultimodalCaption(SAMPLE_IMAGE, 'Describe');

        expect(caption).toBe('A scenic sunset.');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/openai/caption-image');
        const body = JSON.parse(init.body);
        expect(body.reverse_proxy).toBe('https://proxy.example/v1');
        expect(body.proxy_password).toBe('proxy-secret');
        expect(body).not.toHaveProperty('base_url');
    });

    test('valid base_url with empty reverse_proxy sends base_url and empty proxy fields', async () => {
        oaiSettings.reverse_proxy = '';
        oaiSettings.proxy_password = 'stale-proxy-password';
        oaiSettings.base_url = 'https://base.example/v1';

        const caption = await getMultimodalCaption(SAMPLE_IMAGE, 'Describe');

        expect(caption).toBe('A scenic sunset.');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const body = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(body.base_url).toBe('https://base.example/v1');
        expect(body.reverse_proxy).toBe('');
        expect(body.proxy_password).toBe('');
    });

    test('malformed non-empty reverse_proxy throws instead of falling back to official or base_url', async () => {
        oaiSettings.reverse_proxy = 'not-a-valid-url';
        oaiSettings.proxy_password = 'proxy-secret';
        oaiSettings.base_url = 'https://base.example/v1';

        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe'))
            .rejects.toThrow('Invalid reverse proxy URL configured.');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('malformed non-empty base_url with empty reverse_proxy throws instead of falling back to official', async () => {
        oaiSettings.reverse_proxy = '';
        oaiSettings.base_url = 'not-a-valid-base-url';

        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe'))
            .rejects.toThrow('Invalid Base URL configured.');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('allows moonshot and zai captioning via reverse_proxy or base_url when main chat uses the same provider', async () => {
        for (const api of ['moonshot', 'zai']) {
            settings.caption.multimodal_api = api;
            oaiSettings.chat_completion_source = api;
            oaiSettings.reverse_proxy = 'https://proxy.example/v1';
            oaiSettings.proxy_password = 'pw';
            oaiSettings.base_url = '';

            await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe')).resolves.toBe('A scenic sunset.');
            const proxiedBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
            expect(proxiedBody.reverse_proxy).toBe('https://proxy.example/v1');
            expect(proxiedBody).not.toHaveProperty('secret_id');
        }

        // Non-proxied matching main Connection Profile forwards secret_id
        settings.caption.multimodal_api = 'moonshot';
        oaiSettings.chat_completion_source = 'moonshot';
        secretState.api_key_moonshot = true;
        oaiSettings.reverse_proxy = '';
        oaiSettings.proxy_password = '';
        oaiSettings.base_url = 'https://kimi-gw.example/v1';
        settings.connectionManager.selectedProfile = 'p-moon';
        settings.connectionManager.profiles = [
            { id: 'p-moon', mode: 'cc', name: 'Moonshot Main', api: 'moonshot', 'secret-id': 'sec-moon-1' },
        ];

        await getMultimodalCaption(SAMPLE_IMAGE, 'Describe');
        const moonBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(moonBody.base_url).toBe('https://kimi-gw.example/v1');
        expect(moonBody.secret_id).toBe('sec-moon-1');

        // Mismatched main chat provider does not leak base_url, reverse_proxy, proxy_password, or secret_id
        settings.caption.multimodal_api = 'google';
        secretState.api_key_makersuite = true;
        oaiSettings.chat_completion_source = 'moonshot';
        oaiSettings.reverse_proxy = 'https://moonshot-proxy.example/v1';
        oaiSettings.proxy_password = 'moon-proxy-secret';
        oaiSettings.base_url = 'https://moonshot-base.example/v1';
        await getMultimodalCaption(SAMPLE_IMAGE, 'Describe');
        const googleBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(googleBody.reverse_proxy).toBe('');
        expect(googleBody.proxy_password).toBe('');
        expect(googleBody).not.toHaveProperty('base_url');
        expect(googleBody).not.toHaveProperty('secret_id');
    });

    test('matches canonical aliases (anthropic<->claude, google<->makersuite, mistral<->mistralai) and blocks cross-provider endpoint bleed', async () => {
        const pairs = [
            ['anthropic', 'claude', 'api_key_claude', 'sec-claude-1'],
            ['google', 'makersuite', 'api_key_makersuite', 'sec-google-1'],
            ['mistral', 'mistralai', 'api_key_mistralai', 'sec-mistral-1'],
        ];

        for (const [captionApi, chatSource, secretKey, secretId] of pairs) {
            settings.caption.multimodal_api = captionApi;
            oaiSettings.chat_completion_source = chatSource;
            oaiSettings.reverse_proxy = '';
            oaiSettings.proxy_password = '';
            oaiSettings.base_url = `https://${chatSource}.example/v1`;
            secretState[secretKey] = true;
            settings.connectionManager.selectedProfile = `p-${chatSource}`;
            settings.connectionManager.profiles = [
                { id: `p-${chatSource}`, mode: 'cc', name: chatSource, api: chatSource, 'secret-id': secretId },
            ];

            await getMultimodalCaption(SAMPLE_IMAGE, 'Describe');
            const sameProviderBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
            expect(sameProviderBody.base_url).toBe(`https://${chatSource}.example/v1`);
            expect(sameProviderBody.secret_id).toBe(secretId);

            // Switch main chat to openai with malformed/foreign endpoints — must NOT throw or leak
            oaiSettings.chat_completion_source = 'openai';
            oaiSettings.reverse_proxy = 'https://openai-proxy.example/v1';
            oaiSettings.proxy_password = 'oai-secret-password';
            oaiSettings.base_url = 'https://openai-base.example/v1';

            await getMultimodalCaption(SAMPLE_IMAGE, 'Describe');
            const crossProviderBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
            expect(crossProviderBody.reverse_proxy).toBe('');
            expect(crossProviderBody.proxy_password).toBe('');
            expect(crossProviderBody).not.toHaveProperty('base_url');
            expect(crossProviderBody).not.toHaveProperty('secret_id');
        }
    });

    test('supports keyless base_url overrides across newly unified cloud caption providers and custom source with strict_secret_id: true', async () => {
        for (const api of ['openrouter', 'groq', 'cohere', 'workers_ai']) {
            settings.caption.multimodal_api = api;
            oaiSettings.chat_completion_source = api;
            oaiSettings.base_url = `http://127.0.0.1:8080/${api}`;
            oaiSettings.reverse_proxy = '';
            oaiSettings.proxy_password = '';
            settings.connectionManager.selectedProfile = `keyless-${api}`;
            settings.connectionManager.profiles = [
                { id: `keyless-${api}`, mode: 'cc', name: `Keyless ${api}`, api, 'base-url': `http://127.0.0.1:8080/${api}` },
            ];

            await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe')).resolves.toBe('A scenic sunset.');
            const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
            expect(body.base_url).toBe(`http://127.0.0.1:8080/${api}`);
            expect(body.strict_secret_id).toBe(true);
            expect(body).not.toHaveProperty('secret_id');
        }

        // Legacy keyless custom profile (using custom_url rather than base_url) must also emit strict_secret_id: true
        secretState.api_key_custom = true;
        settings.caption.multimodal_api = 'custom';
        oaiSettings.chat_completion_source = 'custom';
        oaiSettings.base_url = '';
        oaiSettings.custom_url = 'http://127.0.0.1:8080/v1';
        settings.connectionManager.selectedProfile = 'keyless-custom';
        settings.connectionManager.profiles = [
            { id: 'keyless-custom', mode: 'cc', name: 'Keyless Custom', api: 'custom', 'api-url': 'http://127.0.0.1:8080/v1' },
        ];

        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe')).resolves.toBe('A scenic sunset.');
        const customBody = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(customBody.server_url).toBe('http://127.0.0.1:8080/v1');
        expect(customBody.strict_secret_id).toBe(true);
        expect(customBody).not.toHaveProperty('secret_id');
    });

    test('surfaces upstream error details from non-ok multimodal caption responses', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => JSON.stringify({ error: { message: 'Unsupported image resolution for model' } }),
        });

        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe'))
            .rejects.toThrow('Unsupported image resolution for model');
    });

    test('uses the remembered Manual Custom connection after main chat switches to another source and flat fields are reset', async () => {
        const parkedSettings = {
            custom_url: 'https://parked-relay.example/v1',
            custom_model: 'parked-model',
            custom_include_headers: 'X-Parked: yes',
            custom_include_body: 'seed: 7',
            custom_exclude_body: '- presence_penalty',
            custom_prompt_post_processing: '',
        };
        oaiSettings.chat_completion_source = 'claude';
        oaiSettings.custom_url = '';
        oaiSettings.custom_include_headers = '';
        oaiSettings.custom_include_body = '';
        oaiSettings.custom_exclude_body = '';
        oaiSettings.custom_provider_state = {
            version: 1,
            active: null,
            manual: {
                version: 1,
                settings: parkedSettings,
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: {
                    mode: 'reference',
                    key: 'api_key_custom',
                    id: 'sec-parked-1',
                    endpoint: 'https://parked-relay.example/v1',
                },
            },
            drafts: {},
        };
        settings.caption.multimodal_api = 'custom';
        settings.caption.multimodal_model = 'custom_current';
        settings.caption.allow_reverse_proxy = true;

        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe')).resolves.toBe('A scenic sunset.');
        const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(body.server_url).toBe('https://parked-relay.example/v1');
        expect(body.model).toBe('parked-model');
        expect(body.custom_include_headers).toBe('X-Parked: yes');
        expect(body.custom_include_body).toBe('seed: 7');
        expect(body.custom_exclude_body).toBe('- presence_penalty');
        expect(body.custom_auth).toEqual({
            version: 1,
            auth: { mode: 'bearer', required: false },
            credential: {
                mode: 'reference',
                key: 'api_key_custom',
                id: 'sec-parked-1',
                endpoint: 'https://parked-relay.example/v1',
            },
        });
    });

    test('uses the active Custom connection while main chat is Custom and still reports a missing URL when none is configured', async () => {
        oaiSettings.chat_completion_source = 'custom';
        oaiSettings.custom_url = 'https://active-relay.example/v1';
        oaiSettings.custom_model = 'active-model';
        oaiSettings.custom_provider_state = {
            version: 1,
            active: {
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'legacy-custom', id: null },
            },
            manual: {
                version: 1,
                settings: {
                    custom_url: 'https://stale-manual.example/v1',
                    custom_model: 'manual-model',
                    custom_include_headers: '',
                    custom_include_body: '',
                    custom_exclude_body: '',
                    custom_prompt_post_processing: '',
                },
                provider: null,
                models: { mode: 'discover', suggestions: [] },
                auth: { mode: 'bearer', required: false },
                credential: { mode: 'legacy-custom', id: null },
            },
            drafts: {},
        };
        settings.caption.multimodal_api = 'custom';
        settings.caption.multimodal_model = 'custom_current';

        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe')).resolves.toBe('A scenic sunset.');
        const body = JSON.parse(fetchMock.mock.calls.at(-1)[1].body);
        expect(body.server_url).toBe('https://active-relay.example/v1');
        expect(body.model).toBe('active-model');

        oaiSettings.chat_completion_source = 'claude';
        oaiSettings.custom_url = '';
        oaiSettings.custom_provider_state = { version: 1, active: null, manual: null, drafts: {} };
        await expect(getMultimodalCaption(SAMPLE_IMAGE, 'Describe'))
            .rejects.toThrow('Custom API URL is not set.');
    });
});
