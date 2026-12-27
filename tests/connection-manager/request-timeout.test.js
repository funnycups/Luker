// SPDX-License-Identifier: AGPL-3.0-or-later
import { jest, test, expect } from '@jest/globals';

const settings = { connectionManager: { profiles: [] } };
jest.unstable_mockModule('../../public/scripts/extensions.js', () => ({ extension_settings: settings }));

const { clampRequestTimeout, getProfileRequestTimeoutMs, getRequestTimeoutMs } =
    await import('../../public/scripts/extensions/connection-manager/request-timeout.js');

test('clampRequestTimeout accepts positive seconds and disables everything else', () => {
    expect(clampRequestTimeout(2)).toBe(2);
    expect(clampRequestTimeout(1.5)).toBe(1.5);
    expect(clampRequestTimeout('30')).toBe(30);
    expect(clampRequestTimeout(0)).toBe(0);
    expect(clampRequestTimeout(-5)).toBe(0);
    expect(clampRequestTimeout('abc')).toBe(0);
    expect(clampRequestTimeout(null)).toBe(0);
    expect(clampRequestTimeout(undefined)).toBe(0);
});

test('getProfileRequestTimeoutMs converts seconds to milliseconds', () => {
    expect(getProfileRequestTimeoutMs({ 'request-timeout': 2 })).toBe(2000);
    expect(getProfileRequestTimeoutMs({ 'request-timeout': 0.5 })).toBe(500);
    expect(getProfileRequestTimeoutMs({})).toBe(0);
    expect(getProfileRequestTimeoutMs(null)).toBe(0);
});

test('getRequestTimeoutMs resolves exact profile name without falling back to selectedProfile on miss or incompatible mode', () => {
    settings.connectionManager.profiles = [
        { id: 'p1', mode: 'cc', name: 'Fast', 'request-timeout': 2 },
        { id: 'p2', mode: 'cc', name: 'Slow', 'request-timeout': 10 },
        { id: 'e1', mode: 'embed', name: 'EmbedOnly', 'request-timeout': 25 },
    ];
    settings.connectionManager.selectedProfile = 'p1';
    expect(getRequestTimeoutMs('Slow')).toBe(10_000);
    expect(getRequestTimeoutMs('MissingProfile')).toBe(0);
    expect(getRequestTimeoutMs('EmbedOnly')).toBe(0);
    expect(getRequestTimeoutMs('EmbedOnly', { mode: 'embed' })).toBe(25_000);
    expect(getRequestTimeoutMs()).toBe(2000);
    expect(getRequestTimeoutMs('', { allowActiveFallback: false })).toBe(0);
    settings.connectionManager.selectedProfile = null;
    expect(getRequestTimeoutMs()).toBe(0);
});

test('getRequestTimeoutMs applies unsaved liveAdvanced only to active main-chat fallback and never to explicit named lookups', () => {
    settings.connectionManager.profiles = [
        { id: 'p1', mode: 'cc', name: 'Fast', 'request-timeout': 2 },
        { id: 'p2', mode: 'cc', name: 'Slow', 'request-timeout': 10 },
    ];
    settings.connectionManager.selectedProfile = 'p1';
    settings.connectionManager.liveAdvanced = {
        profileId: 'p1',
        values: { 'request-timeout': 15 },
    };

    expect(getRequestTimeoutMs()).toBe(15_000);
    expect(getRequestTimeoutMs('Fast')).toBe(2000);
    expect(getRequestTimeoutMs('Slow')).toBe(10_000);
    expect(getRequestTimeoutMs('', { allowActiveFallback: false })).toBe(0);
    delete settings.connectionManager.liveAdvanced;
});
