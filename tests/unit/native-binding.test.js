import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from '@jest/globals';

import { resolvePlatformPackageName } from '../../src/native/binding.js';
import { sniffNativeImageFormat } from '../../src/native/image.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SEED_CARD_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/default_Seraphina.png'));

const WEBP_8X6 = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x96, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20, 0x8a, 0x00, 0x00, 0x00, 0x90, 0x03, 0x00, 0x9d,
    0x01, 0x2a, 0x08, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x25, 0xb0, 0x02,
    0x74, 0xba, 0x01, 0xf8, 0x01, 0xfa, 0x80, 0x8b, 0x33, 0xf6, 0x00, 0xfd,
    0x33, 0xf4, 0x80, 0x06, 0x14, 0xbe, 0xca, 0xf9, 0x00, 0x00, 0xfe, 0xff,
    0xfd, 0xc1, 0x1b, 0x09, 0x1f, 0x53, 0x7d, 0xad, 0xff, 0x8d, 0x66, 0xf5,
    0x31, 0xff, 0xa4, 0x1b, 0xc7, 0x9b, 0xf7, 0x7f, 0xe7, 0xbf, 0xff, 0xef,
    0xff, 0xd2, 0x7a, 0x1d, 0xdb, 0x6a, 0x1c, 0x72, 0x1f, 0x10, 0x90, 0xfa,
    0x26, 0xff, 0xea, 0x0e, 0x1f, 0x83, 0x93, 0xbb, 0xfd, 0x39, 0xd5, 0xc6,
    0x77, 0xe7, 0x5b, 0xff, 0xc0, 0xee, 0xc7, 0x66, 0xd9, 0x3e, 0xff, 0x34,
    0x45, 0xf9, 0xff, 0xfd, 0x03, 0xff, 0xff, 0xb3, 0x5f, 0x2c, 0xb5, 0xb1,
    0x27, 0xf8, 0xdb, 0x57, 0xbb, 0xff, 0x6b, 0x47, 0x0f, 0xc9, 0xa8, 0xb9,
    0x37, 0x2d, 0x7d, 0xd7, 0x1f, 0x3f, 0xfe, 0x0d, 0xff, 0xfa, 0xa7, 0x20,
    0x00, 0x00,
]);

describe('resolvePlatformPackageName', () => {
    test('maps desktop and server platform triples to prebuilt package names', () => {
        expect(resolvePlatformPackageName({ platform: 'darwin', arch: 'arm64' })).toBe('@funnycups/luker-native-darwin-arm64');
        expect(resolvePlatformPackageName({ platform: 'darwin', arch: 'x64' })).toBe('@funnycups/luker-native-darwin-x64');
        expect(resolvePlatformPackageName({ platform: 'linux', arch: 'x64', libc: 'gnu' })).toBe('@funnycups/luker-native-linux-x64-gnu');
        expect(resolvePlatformPackageName({ platform: 'linux', arch: 'arm64', libc: 'gnu' })).toBe('@funnycups/luker-native-linux-arm64-gnu');
        expect(resolvePlatformPackageName({ platform: 'linux', arch: 'x64', libc: 'musl' })).toBe('@funnycups/luker-native-linux-x64-musl');
        expect(resolvePlatformPackageName({ platform: 'linux', arch: 'arm64', libc: 'musl' })).toBe('@funnycups/luker-native-linux-arm64-musl');
        expect(resolvePlatformPackageName({ platform: 'win32', arch: 'x64' })).toBe('@funnycups/luker-native-win32-x64');
        expect(resolvePlatformPackageName({ platform: 'win32', arch: 'arm64' })).toBe('@funnycups/luker-native-win32-arm64');
        expect(resolvePlatformPackageName({ platform: 'freebsd', arch: 'x64' })).toBeNull();
        expect(resolvePlatformPackageName({ platform: 'android', arch: 'arm64' })).toBe('@funnycups/luker-native-android-arm64');
        expect(resolvePlatformPackageName({ platform: 'android', arch: 'arm' })).toBe('@funnycups/luker-native-android-arm');
        expect(resolvePlatformPackageName({ platform: 'android', arch: 'x64' })).toBe('@funnycups/luker-native-android-x64');
        expect(resolvePlatformPackageName({ platform: 'android', arch: 'ia32' })).toBeNull();
    });
});

describe('sniffNativeImageFormat', () => {
    test('identifies PNG, JPEG, WebP, GIF, and BMP magic bytes without decoding', () => {
        expect(sniffNativeImageFormat(SEED_CARD_PNG)).toBe('png');
        expect(sniffNativeImageFormat(WEBP_8X6)).toBe('webp');
        expect(sniffNativeImageFormat(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]))).toBe('jpeg');
        expect(sniffNativeImageFormat(Buffer.from('GIF89a\x01\x00\x01\x00'))).toBe('gif');
        expect(sniffNativeImageFormat(Buffer.from('BM\x36\x00\x00\x00'))).toBe('bmp');
        expect(sniffNativeImageFormat(Buffer.from('II*\x00'))).toBeNull();
        expect(sniffNativeImageFormat(Buffer.from([]))).toBeNull();
    });
});
