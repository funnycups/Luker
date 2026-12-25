/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

const saveTtsProviderSettings = jest.fn();
const getCharacters = jest.fn(() => 'Alice');
const getPreviewString = jest.fn(() => 'Preview');

jest.unstable_mockModule('../../public/scripts/extensions/tts/index.js', () => ({
    saveTtsProviderSettings,
    getCharacters,
    getPreviewString,
}));

let GptSoVITSAdapterProvider;

beforeAll(async () => {
    ({ GptSoVITSAdapterProvider } = await import('../../public/scripts/extensions/tts/gpt-sovits-adapter.js'));
});

describe('GptSoVITSAdapterProvider settings binding', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        document.body.innerHTML = '<form id="tts_provider_settings"></form>';
        saveTtsProviderSettings.mockClear();
        globalThis.fetch = jest.fn(async () => ({
            ok: true,
            json: async () => [{ name: 'Alice', voice_id: 'alice' }],
            text: async () => '',
        }));
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    test('hydrates saved provider_endpoint and persists changes from the endpoint input', async () => {
        const provider = new GptSoVITSAdapterProvider();
        $('#tts_provider_settings').append(provider.settingsHtml);

        await provider.loadSettings({
            provider_endpoint: 'http://127.0.0.1:9981',
            text_lang: 'ja',
            media_type: 'wav',
        });

        expect($('#gpt_sovits_adapter_tts_endpoint').val()).toBe('http://127.0.0.1:9981');
        expect($('#text_lang').val()).toBe('ja');
        expect($('#media_type').val()).toBe('wav');
        expect(globalThis.fetch).toHaveBeenCalledWith('http://127.0.0.1:9981/speakers');

        $('#gpt_sovits_adapter_tts_endpoint').val('http://127.0.0.1:9999').trigger('change');

        expect(provider.settings.provider_endpoint).toBe('http://127.0.0.1:9999');
        expect(saveTtsProviderSettings).toHaveBeenCalledTimes(1);

        await provider.fetchTtsVoiceObjects();
        expect(globalThis.fetch).toHaveBeenLastCalledWith('http://127.0.0.1:9999/speakers');
    });

    test('does not mutate defaultSettings when loading saved settings', async () => {
        const provider = new GptSoVITSAdapterProvider();
        $('#tts_provider_settings').append(provider.settingsHtml);

        await provider.loadSettings({ provider_endpoint: 'http://127.0.0.1:9981' });
        await provider.loadSettings({});

        expect(provider.settings.provider_endpoint).toBe('http://localhost:9881');
        expect($('#gpt_sovits_adapter_tts_endpoint').val()).toBe('http://localhost:9881');
    });
});
