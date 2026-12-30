import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
    detectUpdateClient,
    openExternalUpdateUrl,
} from '../public/scripts/update-center.js';

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('detectUpdateClient & openExternalUpdateUrl', () => {
    test('detects desktop, android, ios, harmony, and web shells with loopback rule', () => {
        expect(detectUpdateClient({
            LukerDesktop: { platform: 'darwin', arch: 'arm64', installFlavour: '' },
            location: { hostname: 'luker.example.com' },
        })).toEqual({
            shell: 'desktop',
            isLocalBackend: true,
            desktop: { platform: 'darwin', arch: 'arm64', flavour: '' },
        });

        expect(detectUpdateClient({
            LukerAndroid: { getSupportedAbis: () => JSON.stringify(['arm64-v8a', 'armeabi-v7a']) },
            location: { hostname: '127.0.0.1' },
        })).toEqual({
            shell: 'android',
            isLocalBackend: true,
            android: { abis: ['arm64-v8a', 'armeabi-v7a'], flavor: 'full' },
        });

        expect(detectUpdateClient({
            LukerAndroid: { getSupportedAbis: () => JSON.stringify(['arm64-v8a']) },
            location: { hostname: 'luker.example.com' },
        })).toEqual({
            shell: 'android',
            isLocalBackend: false,
            android: { abis: ['arm64-v8a'], flavor: 'full' },
        });

        expect(detectUpdateClient({
            LukerIOS: { openExternalUrl: () => Promise.resolve(true) },
            location: { hostname: 'localhost' },
        })).toEqual({
            shell: 'ios',
            isLocalBackend: true,
        });

        expect(detectUpdateClient({
            LukerIOS: { openExternalUrl: () => Promise.resolve(true) },
            location: { hostname: 'remote.luker.app' },
        })).toEqual({
            shell: 'ios',
            isLocalBackend: false,
        });

        expect(detectUpdateClient({
            LukerHarmony: { openExternalUrl: () => {} },
            location: { hostname: '[::1]' },
        })).toEqual({
            shell: 'harmony',
            isLocalBackend: true,
        });

        expect(detectUpdateClient({
            LukerHarmony: { openExternalUrl: () => {} },
            location: { hostname: 'remote.luker.app' },
        })).toEqual({
            shell: 'harmony',
            isLocalBackend: false,
        });

        expect(detectUpdateClient({
            location: { hostname: '127.0.0.1' },
        })).toEqual({
            shell: 'web',
            isLocalBackend: true,
        });
    });

    test('openExternalUpdateUrl validates http/https and dispatches to LukerIOS, LukerHarmony, or window.open safely', async () => {
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        const iosOpen = jest.fn(() => Promise.reject(new Error('bridge error')));
        const iosWin = { LukerIOS: { openExternalUrl: iosOpen }, open: jest.fn() };
        expect(openExternalUpdateUrl('javascript:alert(1)', iosWin)).toBe(false);
        expect(openExternalUpdateUrl('data:text/html,x', iosWin)).toBe(false);
        expect(iosOpen).not.toHaveBeenCalled();

        expect(openExternalUpdateUrl('https://github.com/funnycups/Luker/releases', iosWin)).toBe(true);
        expect(iosOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/releases');
        await flushMicrotasks();
        expect(errSpy).toHaveBeenCalled();

        const harmonyOpen = jest.fn();
        expect(openExternalUpdateUrl('https://github.com/funnycups/Luker/commits/release', {
            LukerHarmony: { openExternalUrl: harmonyOpen },
        })).toBe(true);
        expect(harmonyOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/commits/release');

        const winOpen = jest.fn(() => null);
        expect(openExternalUpdateUrl('https://github.com/funnycups/Luker/releases', { open: winOpen })).toBe(true);
        expect(winOpen).toHaveBeenCalledWith('https://github.com/funnycups/Luker/releases', '_blank', 'noopener,noreferrer');
    });
});
