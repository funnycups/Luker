import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from '@jest/globals';

import {
    EXPECTED_NATIVE_ABI_VERSION,
    resolveNativeBinding,
} from '../../src/native/binding.js';
import { sniffNativeImageFormat } from '../../src/native/image.js';
import { resolveSqliteDriver } from '../../src/storage/engines/sqlite-driver.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SEED_CARD_PNG = fs.readFileSync(path.join(REPO_ROOT, 'default/content/default_Seraphina.png'));

// Valid 8x6 lossy VP8 WebP fixture header + payload for magic-byte sniffing.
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

function makeValidBinding(overrides = {}) {
    return {
        version: '0.1.0',
        abiVersion: EXPECTED_NATIVE_ABI_VERSION,
        platform: 'test',
        arch: 'arm64',
        ping: () => 'pong',
        capabilities: {
            sqlite: false,
            json: false,
            image: false,
            tokenizer: false,
            git: false,
        },
        ...overrides,
    };
}

describe('src/native/binding.js', () => {
    test('returns null immediately when LUKER_NATIVE_DISABLE=1', () => {
        let linkedCalled = false;
        let requireCalled = false;
        const result = resolveNativeBinding({
            env: { LUKER_NATIVE_DISABLE: '1', LUKER_NATIVE_ADDON: '/nonexistent/addon.node' },
            linkedBinding: () => {
                linkedCalled = true;
                return makeValidBinding();
            },
            requireFn: () => {
                requireCalled = true;
                return makeValidBinding();
            },
        });
        expect(result).toBeNull();
        expect(linkedCalled).toBe(false);
        expect(requireCalled).toBe(false);
    });

    test('loads explicit LUKER_NATIVE_ADDON and throws loudly when it fails or mismatches ABI', () => {
        const expected = makeValidBinding({ version: '1.2.3' });
        const loaded = resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: '/tmp/custom-luker.node' },
            linkedBinding: null,
            requireFn: (target) => {
                expect(target).toBe(path.resolve('/tmp/custom-luker.node'));
                return expected;
            },
        });
        expect(loaded).toBe(expected);

        expect(() => resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: '/tmp/missing-luker.node' },
            linkedBinding: null,
            requireFn: () => {
                throw new Error('Cannot find module');
            },
        })).toThrow(/Failed to load native addon from LUKER_NATIVE_ADDON=/);

        expect(() => resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: '/tmp/bad-abi.node' },
            linkedBinding: null,
            requireFn: () => makeValidBinding({ abiVersion: 999 }),
        })).toThrow(/Native binding ABI mismatch/);
    });

    test('returns null on real host process._linkedBinding when absent and throws loudly on non-missing init errors', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-native-binding-'));
        try {
            // Real host Node runtime without a statically linked luker_native module returns null cleanly.
            const fromRealProcess = resolveNativeBinding({
                env: {},
                rootDir: tmpDir,
            });
            expect(fromRealProcess).toBeNull();

            expect(() => resolveNativeBinding({
                env: {},
                linkedBinding: () => {
                    throw new Error('Native init crashed');
                },
                rootDir: tmpDir,
            })).toThrow(/Failed to initialize linked native binding/);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('src/storage/engines/sqlite-driver.js', () => {
    test('prefers native sqlite Database when native binding advertises sqlite capability', () => {
        class FakeNativeDb {}
        let requireCalled = false;
        const resolved = resolveSqliteDriver({
            getBinding: () => ({
                capabilities: { sqlite: true },
                sqlite: { Database: FakeNativeDb },
            }),
            requireFn: () => {
                requireCalled = true;
                throw new Error('should not load desktop addon');
            },
        });
        expect(resolved).toEqual({ Database: FakeNativeDb, driver: 'native' });
        expect(requireCalled).toBe(false);
    });

    test('throws loudly if native binding claims sqlite capability without a Database constructor', () => {
        expect(() => resolveSqliteDriver({
            getBinding: () => ({
                capabilities: { sqlite: true },
                sqlite: {},
            }),
        })).toThrow(/sqlite\.Database constructor is missing/);
    });

    test('loads desktop addon when native sqlite is absent and throws loudly if unavailable', () => {
        class FakeAddonDb {}
        const resolved = resolveSqliteDriver({
            getBinding: () => null,
            requireFn: () => FakeAddonDb,
        });
        expect(resolved).toEqual({ Database: FakeAddonDb, driver: 'addon' });

        expect(() => resolveSqliteDriver({
            getBinding: () => null,
            requireFn: () => {
                throw new Error('Cannot find module');
            },
        })).toThrow(/SQLite storage driver is unavailable/);
    });
});

describe('src/native/image.js format sniffing', () => {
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
