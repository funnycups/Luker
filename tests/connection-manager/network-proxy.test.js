// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '@jest/globals';
import {
    getNetworkProxyFromSettings,
    getProfileNetworkProxy,
    normalizeNetworkProxyUrl,
} from '../../public/scripts/extensions/connection-manager/profile-lookup.js';

test('getProfileNetworkProxy trims the profile field, clears legacy pac+* values, and treats missing values as empty', () => {
    expect(getProfileNetworkProxy({ 'network-proxy': '  http://127.0.0.1:7890  ' })).toBe('http://127.0.0.1:7890');
    expect(getProfileNetworkProxy({ 'network-proxy': 'pac+http://127.0.0.1:8080/proxy.pac' })).toBe('');
    expect(getProfileNetworkProxy({ 'network-proxy': '  PAC+DATA:application/x-ns-proxy-autoconfig,test  ' })).toBe('');
    expect(getProfileNetworkProxy({ 'network-proxy': 'pac+file:///tmp/proxy.pac' })).toBe('');
    expect(getProfileNetworkProxy({ 'network-proxy': '' })).toBe('');
    expect(getProfileNetworkProxy({})).toBe('');
    expect(getProfileNetworkProxy(null)).toBe('');
});

test('getNetworkProxyFromSettings resolves an exact profile name without falling back to selectedProfile on miss or incompatible mode', () => {
    const cmSettings = {
        profiles: [
            { id: 'p1', mode: 'cc', name: 'Fast', 'network-proxy': 'http://127.0.0.1:7891' },
            { id: 'p2', mode: 'cc', name: 'Slow', 'network-proxy': 'socks5://127.0.0.1:1080' },
            { id: 'e1', mode: 'embed', name: 'EmbedOnly', 'network-proxy': 'http://127.0.0.1:9999' },
            { id: 'r1', mode: 'rerank', name: 'RerankOnly', 'network-proxy': 'http://127.0.0.1:9998' },
        ],
        selectedProfile: 'p1',
    };

    expect(getNetworkProxyFromSettings(cmSettings, 'Slow')).toBe('socks5://127.0.0.1:1080');
    expect(getNetworkProxyFromSettings(cmSettings, 'MissingProfile')).toBe('');
    expect(getNetworkProxyFromSettings(cmSettings, 'EmbedOnly')).toBe('');
    expect(getNetworkProxyFromSettings(cmSettings, 'RerankOnly')).toBe('');
    expect(getNetworkProxyFromSettings(cmSettings, 'EmbedOnly', { mode: 'embed' })).toBe('http://127.0.0.1:9999');
    expect(getNetworkProxyFromSettings(cmSettings)).toBe('http://127.0.0.1:7891');
    expect(getNetworkProxyFromSettings(cmSettings, '', { allowActiveFallback: false })).toBe('');

    cmSettings.selectedProfile = null;
    expect(getNetworkProxyFromSettings(cmSettings)).toBe('');
});

test('getNetworkProxyFromSettings applies unsaved liveAdvanced only to active main-chat fallback and never to explicit named lookups', () => {
    const cmSettings = {
        profiles: [
            { id: 'p1', mode: 'cc', name: 'Fast', 'network-proxy': 'http://127.0.0.1:7891' },
            { id: 'p2', mode: 'cc', name: 'Slow', 'network-proxy': 'socks5://127.0.0.1:1080' },
        ],
        selectedProfile: 'p1',
        liveAdvanced: {
            profileId: 'p1',
            values: { 'network-proxy': 'http://127.0.0.1:9000' },
        },
    };

    expect(getNetworkProxyFromSettings(cmSettings)).toBe('http://127.0.0.1:9000');
    expect(getNetworkProxyFromSettings(cmSettings, 'Fast')).toBe('http://127.0.0.1:7891');
    expect(getNetworkProxyFromSettings(cmSettings, 'Slow')).toBe('socks5://127.0.0.1:1080');
    expect(getNetworkProxyFromSettings(cmSettings, '', { allowActiveFallback: false })).toBe('');
});

test('normalizeNetworkProxyUrl accepts supported concrete proxy protocols', () => {
    expect(normalizeNetworkProxyUrl('')).toBe('');
    expect(normalizeNetworkProxyUrl('  http://127.0.0.1:7890  ')).toBe('http://127.0.0.1:7890');
    expect(normalizeNetworkProxyUrl('https://user:pass@proxy.example:443')).toBe('https://user:pass@proxy.example:443');
    expect(normalizeNetworkProxyUrl('socks://127.0.0.1:1080')).toBe('socks://127.0.0.1:1080');
    expect(normalizeNetworkProxyUrl('socks4://127.0.0.1:1080')).toBe('socks4://127.0.0.1:1080');
    expect(normalizeNetworkProxyUrl('socks4a://127.0.0.1:1080')).toBe('socks4a://127.0.0.1:1080');
    expect(normalizeNetworkProxyUrl('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
    expect(normalizeNetworkProxyUrl('socks5h://127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
});

test('normalizeNetworkProxyUrl rejects malformed URLs, unsupported protocols, and pac+* schemes', () => {
    expect(() => normalizeNetworkProxyUrl('not a url')).toThrow(/Invalid proxy URL/);
    expect(() => normalizeNetworkProxyUrl('ftp://127.0.0.1:21')).toThrow(/Unsupported proxy protocol/);
    expect(() => normalizeNetworkProxyUrl('pac+data:text/plain,x')).toThrow(/Unsupported proxy protocol/);
    expect(() => normalizeNetworkProxyUrl('pac+file:///tmp/proxy.pac')).toThrow(/Unsupported proxy protocol/);
    expect(() => normalizeNetworkProxyUrl('pac+http://127.0.0.1:8080/proxy.pac')).toThrow(/Unsupported proxy protocol/);
    expect(() => normalizeNetworkProxyUrl('pac+https://proxy.example/proxy.pac')).toThrow(/Unsupported proxy protocol/);
    expect(() => normalizeNetworkProxyUrl('pac+ftp://proxy.example/proxy.pac')).toThrow(/Unsupported proxy protocol/);
});
