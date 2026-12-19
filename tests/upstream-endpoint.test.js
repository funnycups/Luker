import { describe, expect, jest, test } from '@jest/globals';

import {
    assertHttpUpstreamUrl,
    isInvalidUrlError,
    resolveEndpointMode,
    resolveReverseProxyUrl,
    resolveUpstreamEndpoint,
    resolveVertexBaseUrl,
} from '../src/util/upstream-endpoint.js';

describe('resolveEndpointMode', () => {
    test('trims whitespace and prefers reverse_proxy over base_url', () => {
        expect(resolveEndpointMode({
            reverse_proxy: '  https://proxy.example/v1  ',
            base_url: 'https://base.example/v1',
        })).toEqual({
            mode: 'reverse_proxy',
            rawUrl: 'https://proxy.example/v1',
            hasCustomUrl: true,
        });
    });

    test('returns base_url mode when reverse_proxy is empty or whitespace', () => {
        expect(resolveEndpointMode({
            reverse_proxy: '   ',
            base_url: '  https://base.example/v1  ',
        })).toEqual({
            mode: 'base_url',
            rawUrl: 'https://base.example/v1',
            hasCustomUrl: true,
        });
    });

    test('returns official mode when both are empty, whitespace, or missing', () => {
        expect(resolveEndpointMode({ reverse_proxy: '  ', base_url: '' })).toEqual({
            mode: 'official',
            rawUrl: '',
            hasCustomUrl: false,
        });
        expect(resolveEndpointMode({})).toEqual({
            mode: 'official',
            rawUrl: '',
            hasCustomUrl: false,
        });
        expect(resolveEndpointMode(undefined)).toEqual({
            mode: 'official',
            rawUrl: '',
            hasCustomUrl: false,
        });
    });
});

describe('resolveReverseProxyUrl', () => {
    test.each([
        ['https://proxy.example', 'https://proxy.example/v1'],
        ['https://proxy.example/', 'https://proxy.example/v1'],
        ['https://proxy.example/v2/', 'https://proxy.example/v2'],
        ['https://proxy.example/v1/chat/completions', 'https://proxy.example/v1'],
        ['https://proxy.example/v1/completions', 'https://proxy.example/v1'],
        ['https://proxy.example/v1/models', 'https://proxy.example/v1'],
        ['https://proxy.example/v1/embeddings', 'https://proxy.example/v1'],
        ['https://proxy.example/v1/moderations', 'https://proxy.example/v1'],
        ['https://proxy.example/v1/images/generations', 'https://proxy.example/v1'],
        ['https://proxy.example/gw/v1/chat/completions/', 'https://proxy.example/gw/v1'],
        ['https://proxy.example/gw', 'https://proxy.example/gw/v1'],
    ])('openai: %s -> %s', (input, expected) => {
        expect(resolveReverseProxyUrl('openai', input)).toBe(expected);
    });

    test.each([
        'claude',
        'makersuite',
        'vertexai',
        'mistral',
        'deepseek',
        'xai',
        'moonshot',
        'zai',
    ])('%s preserves verbatim prefix and strips only trailing slashes', (source) => {
        expect(resolveReverseProxyUrl(source, 'https://proxy.example/gw/v1beta/')).toBe('https://proxy.example/gw/v1beta');
        expect(resolveReverseProxyUrl(source, 'https://proxy.example/gw/v1beta///')).toBe('https://proxy.example/gw/v1beta');
        expect(resolveReverseProxyUrl(source, 'https://proxy.example/v1')).toBe('https://proxy.example/v1');
        expect(resolveReverseProxyUrl(source, 'https://proxy.example/gw/v1beta1')).toBe('https://proxy.example/gw/v1beta1');
        expect(resolveReverseProxyUrl(source, 'https://proxy.example/')).toBe('https://proxy.example');
    });

    test.each([
        ['openai', 'not a url'],
        ['openai', ''],
        ['openai', 'ftp://proxy.example/v1'],
        ['claude', 'not a url'],
        ['claude', ''],
        ['makersuite', 'ftp://proxy.example/gw'],
        ['vertexai', 'javascript:alert(1)'],
    ])('throws Error on invalid or non-http(s) URL (%s: %s)', (source, input) => {
        expect(() => resolveReverseProxyUrl(source, input)).toThrow(TypeError);
    });
});

describe('resolveUpstreamEndpoint', () => {
    test('uses reverse_proxy and proxy_password without calling readSecret', () => {
        const readSecret = jest.fn(() => 'official-key');

        const result = resolveUpstreamEndpoint({
            source: 'claude',
            body: {
                reverse_proxy: 'https://proxy.example/gw/v1/',
                base_url: 'https://base.example/v1',
                proxy_password: 'p-key',
            },
            defaultUrl: 'https://api.anthropic.com/v1',
            readSecret,
        });

        expect(result).toEqual({
            mode: 'reverse_proxy',
            url: 'https://proxy.example/gw/v1',
            rawUrl: 'https://proxy.example/gw/v1/',
            apiKey: 'p-key',
            hasCustomUrl: true,
        });
        expect(readSecret).not.toHaveBeenCalled();
    });

    test('reverse_proxy with empty proxy_password returns empty apiKey without calling readSecret', () => {
        const readSecret = jest.fn(() => 'official-key');

        const result = resolveUpstreamEndpoint({
            source: 'openai',
            body: {
                reverse_proxy: 'https://proxy.example',
                proxy_password: '',
            },
            defaultUrl: 'https://api.openai.com/v1',
            readSecret,
        });

        expect(result).toEqual({
            mode: 'reverse_proxy',
            url: 'https://proxy.example/v1',
            rawUrl: 'https://proxy.example',
            apiKey: '',
            hasCustomUrl: true,
        });
        expect(readSecret).not.toHaveBeenCalled();
    });

    test.each([123, true, {}])('reverse_proxy with non-string proxy_password (%p) returns empty apiKey', (proxyPassword) => {
        const readSecret = jest.fn(() => 'official-key');

        const result = resolveUpstreamEndpoint({
            source: 'openai',
            body: {
                reverse_proxy: 'https://proxy.example',
                proxy_password: proxyPassword,
            },
            defaultUrl: 'https://api.openai.com/v1',
            readSecret,
        });

        expect(result.apiKey).toBe('');
        expect(readSecret).not.toHaveBeenCalled();
    });

    test('base_url mode normalizes URL and reads saved secret ignoring stale proxy_password', () => {
        const readSecret = jest.fn(() => 'saved-key');

        const result = resolveUpstreamEndpoint({
            source: 'makersuite',
            body: {
                base_url: 'https://gw.example/gemini/v1beta',
                proxy_password: 'stale-pw',
            },
            defaultUrl: 'https://generativelanguage.googleapis.com',
            readSecret,
        });

        expect(result).toEqual({
            mode: 'base_url',
            url: 'https://gw.example/gemini',
            rawUrl: 'https://gw.example/gemini/v1beta',
            apiKey: 'saved-key',
            hasCustomUrl: true,
        });
        expect(readSecret).toHaveBeenCalledTimes(1);
    });

    test('base_url mode with empty secret returns empty apiKey and hasCustomUrl true', () => {
        const result = resolveUpstreamEndpoint({
            source: 'deepseek',
            body: {
                base_url: 'https://gw.example/deepseek',
            },
            defaultUrl: 'https://api.deepseek.com',
            readSecret: () => '',
        });

        expect(result).toEqual({
            mode: 'base_url',
            url: 'https://gw.example/deepseek',
            rawUrl: 'https://gw.example/deepseek',
            apiKey: '',
            hasCustomUrl: true,
        });
    });

    test('official mode returns defaultUrl and saved secret ignoring stale proxy_password', () => {
        const readSecret = jest.fn(() => 'saved-key');

        const result = resolveUpstreamEndpoint({
            source: 'claude',
            body: {
                proxy_password: 'stale-pw',
            },
            defaultUrl: 'https://api.anthropic.com/v1',
            readSecret,
        });

        expect(result).toEqual({
            mode: 'official',
            url: 'https://api.anthropic.com/v1',
            rawUrl: '',
            apiKey: 'saved-key',
            hasCustomUrl: false,
        });
        expect(readSecret).toHaveBeenCalledTimes(1);
    });
});

describe('resolveVertexBaseUrl', () => {
    const getVertexApiHost = (region) => `https://${region}-aiplatform.googleapis.com`;

    test('uses reverse_proxy verbatim with trailing slash stripped', () => {
        expect(resolveVertexBaseUrl(
            { reverse_proxy: 'https://v.example/gw/v1/' },
            'us-central1',
            getVertexApiHost,
        )).toEqual({
            mode: 'reverse_proxy',
            origin: 'https://v.example/gw/v1',
            rawUrl: 'https://v.example/gw/v1/',
            hasCustomUrl: true,
        });
    });

    test('normalizes base_url via vertexai provider rules', () => {
        expect(resolveVertexBaseUrl(
            { base_url: 'https://v.example/gw/v1beta1/' },
            'us-central1',
            getVertexApiHost,
        )).toEqual({
            mode: 'base_url',
            origin: 'https://v.example/gw',
            rawUrl: 'https://v.example/gw/v1beta1/',
            hasCustomUrl: true,
        });
    });

    test('falls back to getVertexApiHost(region) in official mode', () => {
        expect(resolveVertexBaseUrl(
            {},
            'us-central1',
            getVertexApiHost,
        )).toEqual({
            mode: 'official',
            origin: 'https://us-central1-aiplatform.googleapis.com',
            rawUrl: '',
            hasCustomUrl: false,
        });
    });
});

describe('assertHttpUpstreamUrl and isInvalidUrlError', () => {
    test('accepts http and https URLs and returns the parsed URL instance', () => {
        expect(assertHttpUpstreamUrl('http://127.0.0.1:8080/v1').href).toBe('http://127.0.0.1:8080/v1');
        expect(assertHttpUpstreamUrl('  https://gateway.example/gw  ').href).toBe('https://gateway.example/gw');
    });

    test.each(['', 'not-a-url', 'ftp://gateway.example/v1', 'javascript:alert(1)'])(
        'throws TypeError for invalid or non-http(s) URL %p',
        (badUrl) => {
            expect(() => assertHttpUpstreamUrl(badUrl, 'Base URL')).toThrow(TypeError);
        },
    );

    test('isInvalidUrlError recognizes TypeError, name TypeError, and ERR_INVALID_URL', () => {
        expect(isInvalidUrlError(new TypeError('bad url'))).toBe(true);
        expect(isInvalidUrlError({ name: 'TypeError', message: 'cross-realm' })).toBe(true);
        expect(isInvalidUrlError({ code: 'ERR_INVALID_URL', message: 'node invalid url' })).toBe(true);
        expect(isInvalidUrlError(new Error('network error'))).toBe(false);
        expect(isInvalidUrlError(null)).toBe(false);
    });
});
