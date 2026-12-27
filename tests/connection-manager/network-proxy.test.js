// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, test, expect } from '@jest/globals';

const settings = { connectionManager: { profiles: [] } };
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({ extension_settings: settings }));

const { getProfileNetworkProxy, getNetworkProxy, normalizeNetworkProxyUrl } =
    await import('../../public/scripts/extensions/connection-manager/network-proxy.js');

test('getProfileNetworkProxy trims the profile field and treats missing values as empty', () => {
    expect(getProfileNetworkProxy({ 'network-proxy': '  http://127.0.0.1:7890  ' })).toBe('http://127.0.0.1:7890');
    expect(getProfileNetworkProxy({ 'network-proxy': '' })).toBe('');
    expect(getProfileNetworkProxy({})).toBe('');
    expect(getProfileNetworkProxy(null)).toBe('');
});

test('getNetworkProxy resolves an exact profile name without falling back to selectedProfile on miss or incompatible mode', () => {
    settings.connectionManager.profiles = [
        { id: 'p1', mode: 'cc', name: 'Fast', 'network-proxy': 'http://127.0.0.1:7891' },
        { id: 'p2', mode: 'cc', name: 'Slow', 'network-proxy': 'socks5://127.0.0.1:1080' },
        { id: 'e1', mode: 'embed', name: 'EmbedOnly', 'network-proxy': 'http://127.0.0.1:9999' },
        { id: 'r1', mode: 'rerank', name: 'RerankOnly', 'network-proxy': 'http://127.0.0.1:9998' },
    ];
    settings.connectionManager.selectedProfile = 'p1';

    expect(getNetworkProxy('Slow')).toBe('socks5://127.0.0.1:1080');
    expect(getNetworkProxy('MissingProfile')).toBe('');
    expect(getNetworkProxy('EmbedOnly')).toBe('');
    expect(getNetworkProxy('RerankOnly')).toBe('');
    expect(getNetworkProxy('EmbedOnly', { mode: 'embed' })).toBe('http://127.0.0.1:9999');
    expect(getNetworkProxy()).toBe('http://127.0.0.1:7891');
    expect(getNetworkProxy('', { allowActiveFallback: false })).toBe('');

    settings.connectionManager.selectedProfile = null;
    expect(getNetworkProxy()).toBe('');
});

test('getNetworkProxy applies unsaved liveAdvanced only to active main-chat fallback and never to explicit named lookups', () => {
    settings.connectionManager.profiles = [
        { id: 'p1', mode: 'cc', name: 'Fast', 'network-proxy': 'http://127.0.0.1:7891' },
        { id: 'p2', mode: 'cc', name: 'Slow', 'network-proxy': 'socks5://127.0.0.1:1080' },
    ];
    settings.connectionManager.selectedProfile = 'p1';
    settings.connectionManager.liveAdvanced = {
        profileId: 'p1',
        values: { 'network-proxy': 'http://127.0.0.1:9000' },
    };

    expect(getNetworkProxy()).toBe('http://127.0.0.1:9000');
    expect(getNetworkProxy('Fast')).toBe('http://127.0.0.1:7891');
    expect(getNetworkProxy('Slow')).toBe('socks5://127.0.0.1:1080');
    expect(getNetworkProxy('', { allowActiveFallback: false })).toBe('');
    delete settings.connectionManager.liveAdvanced;
});

test('normalizeNetworkProxyUrl accepts supported proxy protocols', () => {
    expect(normalizeNetworkProxyUrl('')).toBe('');
    expect(normalizeNetworkProxyUrl('  http://127.0.0.1:7890  ')).toBe('http://127.0.0.1:7890');
    expect(normalizeNetworkProxyUrl('https://user:pass@proxy.example:443')).toBe('https://user:pass@proxy.example:443');
    expect(normalizeNetworkProxyUrl('socks5h://127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
});

test('normalizeNetworkProxyUrl rejects malformed URLs and unsupported protocols', () => {
    expect(() => normalizeNetworkProxyUrl('not a url')).toThrow(/Invalid proxy URL/);
    expect(() => normalizeNetworkProxyUrl('ftp://127.0.0.1:21')).toThrow(/Unsupported proxy protocol/);
});
