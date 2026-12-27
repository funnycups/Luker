import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from '@jest/globals';

import {
    EXPECTED_NATIVE_ABI_VERSION,
    NATIVE_BINDING_NAME,
    resolveNativeBinding,
} from '../../src/native/binding.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILT_ADDON_PATH = path.join(REPO_ROOT, 'native-core', 'build', 'luker_native.node');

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
            existsSync: () => true,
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

    test('uses statically linked binding on mobile and ignores standard missing-linked-module errors on desktop', () => {
        const mobileBinding = makeValidBinding({ platform: 'ios' });
        const fromMobile = resolveNativeBinding({
            env: {},
            linkedBinding: (name) => {
                expect(name).toBe(NATIVE_BINDING_NAME);
                return mobileBinding;
            },
            existsSync: () => false,
        });
        expect(fromMobile).toBe(mobileBinding);

        const fromDesktop = resolveNativeBinding({
            env: {},
            linkedBinding: (name) => {
                throw new Error(`No such module: ${name}`);
            },
            existsSync: () => false,
        });
        expect(fromDesktop).toBeNull();

        // Real host Node runtime without a statically linked luker_native module returns null cleanly.
        const fromRealProcess = resolveNativeBinding({
            env: {},
            existsSync: () => false,
        });
        expect(fromRealProcess).toBeNull();

        expect(() => resolveNativeBinding({
            env: {},
            linkedBinding: () => {
                throw new Error('Native init crashed');
            },
            existsSync: () => false,
        })).toThrow(/Failed to initialize linked native binding/);
    });

    test('loads local prebuilt desktop addon when present and returns null without compiling when absent', () => {
        const localBinding = makeValidBinding({ platform: 'darwin' });
        const loaded = resolveNativeBinding({
            env: {},
            linkedBinding: null,
            existsSync: (p) => p.endsWith(path.join('native-core', 'build', 'luker_native.node')),
            requireFn: () => localBinding,
            rootDir: '/fake/repo',
        });
        expect(loaded).toBe(localBinding);

        const missing = resolveNativeBinding({
            env: {},
            linkedBinding: null,
            existsSync: () => false,
            requireFn: () => {
                throw new Error('should not require when file does not exist');
            },
            rootDir: '/fake/repo',
        });
        expect(missing).toBeNull();
    });

    test('loads real compiled desktop luker_native.node addon when built on disk', () => {
        if (!fs.existsSync(BUILT_ADDON_PATH)) {
            return;
        }
        const binding = resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: BUILT_ADDON_PATH },
        });
        expect(binding).not.toBeNull();
        expect(binding.abiVersion).toBe(EXPECTED_NATIVE_ABI_VERSION);
        expect(typeof binding.version).toBe('string');
        expect(binding.ping()).toBe('pong');
        expect(binding.capabilities).toEqual({
            sqlite: expect.any(Boolean),
            json: expect.any(Boolean),
            image: expect.any(Boolean),
            tokenizer: expect.any(Boolean),
            git: expect.any(Boolean),
        });
    });
});
