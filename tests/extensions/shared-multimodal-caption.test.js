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
};

const oaiSettings = {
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

const secretState = {
    api_key_openai: true,
};

jest.unstable_mockModule('../../public/script.js', () => ({
    CONNECT_API_MAP: {},
    createModelIcon: () => '',
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    substituteParams: (s) => s,
}));
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({
    extension_settings: settings,
    openThirdPartyExtensionMenu: () => {},
}));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...vals) => strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
}));
jest.unstable_mockModule('../../public/scripts/openai.js', () => ({
    oai_settings: oaiSettings,
    proxies: [],
    ZAI_ENDPOINT: { COMMON: 'common' },
    POLLINATIONS_ENDPOINT: { AUTHENTICATED: 'authenticated' },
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
        oaiSettings.reverse_proxy = '';
        oaiSettings.proxy_password = '';
        oaiSettings.base_url = '';
        secretState.api_key_openai = true;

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
});
