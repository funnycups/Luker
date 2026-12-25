import { describe, expect, test } from '@jest/globals';
import {
    isAllowedDesktopMediaPermission,
    isAllowedSessionPermission,
    normalizeHttpOrigin,
    resolvePermissionRequestUrl,
} from '../desktop-app/media-permission.js';

describe('desktop media permission policy', () => {
    test('normalizeHttpOrigin canonicalizes http and https origins and rejects other schemes', () => {
        expect(normalizeHttpOrigin('HTTP://127.0.0.1:8000/chat?a=1#b')).toBe('http://127.0.0.1:8000');
        expect(normalizeHttpOrigin('http://127.0.0.1:80/')).toBe('http://127.0.0.1');
        expect(normalizeHttpOrigin('https://Luker.Example:443/path')).toBe('https://luker.example');
        expect(normalizeHttpOrigin('https://Luker.Example:8443/path')).toBe('https://luker.example:8443');
        expect(normalizeHttpOrigin('http://[::1]:8000/')).toBe('http://[::1]:8000');
        expect(normalizeHttpOrigin('file:///tmp/index.html')).toBe('');
        expect(normalizeHttpOrigin('null')).toBe('');
        expect(normalizeHttpOrigin('')).toBe('');
        expect(normalizeHttpOrigin(null)).toBe('');
    });

    test('allows media permission when origin matches active Luker origin exactly', () => {
        expect(isAllowedDesktopMediaPermission(
            'media',
            'http://127.0.0.1:8000/chat',
            'http://127.0.0.1:8000',
        )).toBe(true);
        expect(isAllowedDesktopMediaPermission(
            'media',
            'https://luker.example:443/settings',
            'https://luker.example',
        )).toBe(true);
        expect(isAllowedDesktopMediaPermission(
            'media',
            'https://luker.example:8443',
            'https://LUKER.EXAMPLE:8443/',
        )).toBe(true);
    });

    test('denies mismatched host, port, scheme, and arbitrary external origins', () => {
        const active = 'http://127.0.0.1:8000';
        expect(isAllowedDesktopMediaPermission('media', 'http://127.0.0.1:8001/', active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', 'https://127.0.0.1:8000/', active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', 'http://localhost:8000/', active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', 'https://evil.example', active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', 'https://evil.example', 'https://luker.example')).toBe(false);
    });

    test('denies non-media permissions and missing or non-http origins', () => {
        const active = 'http://127.0.0.1:8000';
        expect(isAllowedDesktopMediaPermission('geolocation', active, active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('notifications', active, active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('display-capture', active, active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', active, '')).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', active, null)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', 'null', active)).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', 'file:///app/index.html', 'file:///app/index.html')).toBe(false);
    });

    test('resolvePermissionRequestUrl prefers securityOrigin, respects opaque null, and avoids webContents fallback when details exist', () => {
        const webContents = { getURL: () => 'http://127.0.0.1:8000/chat' };
        expect(resolvePermissionRequestUrl(
            { securityOrigin: 'https://evil.example', requestingUrl: 'http://127.0.0.1:8000/chat' },
            webContents,
        )).toBe('https://evil.example');
        expect(resolvePermissionRequestUrl(
            { securityOrigin: 'null', requestingUrl: 'http://127.0.0.1:8000/chat' },
            webContents,
        )).toBe('null');
        expect(resolvePermissionRequestUrl(
            { securityOrigin: '', requestingUrl: 'http://127.0.0.1:8000/settings' },
            webContents,
        )).toBe('http://127.0.0.1:8000/settings');
        expect(resolvePermissionRequestUrl({}, webContents)).toBe('');
        expect(resolvePermissionRequestUrl(undefined, webContents)).toBe('http://127.0.0.1:8000/chat');
        expect(resolvePermissionRequestUrl(null, null)).toBe('');
    });

    test('isAllowedSessionPermission allows scoped app permissions only on matching active and embedding origins', () => {
        const active = 'http://127.0.0.1:8000';
        const allowedPermissions = [
            'media',
            'notifications',
            'clipboard-sanitized-write',
            'clipboard-read',
            'fullscreen',
        ];
        for (const permission of allowedPermissions) {
            expect(isAllowedSessionPermission(permission, `${active}/chat`, active, undefined)).toBe(true);
            expect(isAllowedSessionPermission(permission, `${active}/chat`, active, `${active}/`)).toBe(true);
            expect(isAllowedSessionPermission(permission, 'https://evil.example', active, undefined)).toBe(false);
            expect(isAllowedSessionPermission(permission, 'http://127.0.0.1:8001', active, undefined)).toBe(false);
            expect(isAllowedSessionPermission(permission, 'null', active, undefined)).toBe(false);
            expect(isAllowedSessionPermission(permission, active, active, 'https://evil.example')).toBe(false);
            expect(isAllowedSessionPermission(permission, active, active, 'null')).toBe(false);
            expect(isAllowedSessionPermission(permission, active, '', undefined)).toBe(false);
        }

        const deniedPermissions = ['geolocation', 'display-capture', 'openExternal', 'midi'];
        for (const permission of deniedPermissions) {
            expect(isAllowedSessionPermission(permission, active, active, active)).toBe(false);
        }
    });

    test('allows same-origin audio and video media requests while rejecting unknown mediaTypes or cross-origin audio', () => {
        const active = 'http://127.0.0.1:8000';
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaTypes: ['audio'] })).toBe(true);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaTypes: ['video'] })).toBe(true);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaTypes: ['video', 'audio'] })).toBe(true);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaType: 'audio' })).toBe(true);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaType: 'video' })).toBe(true);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaType: 'unknown' })).toBe(true);

        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaTypes: [] })).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaTypes: ['audio', 'unknown'] })).toBe(false);
        expect(isAllowedDesktopMediaPermission('media', `${active}/chat`, active, { mediaType: 'screen' })).toBe(false);

        expect(isAllowedDesktopMediaPermission('media', 'https://evil.example', active, { mediaTypes: ['audio'] })).toBe(false);
        expect(isAllowedSessionPermission('media', `${active}/chat`, active, `${active}/`, { mediaTypes: ['audio'] })).toBe(true);
        expect(isAllowedSessionPermission('media', `${active}/chat`, active, 'https://evil.example', { mediaTypes: ['audio'] })).toBe(false);
    });
});
