import { describe, expect, test } from '@jest/globals';

import {
    EXPECTED_NATIVE_ABI_VERSION,
    resolveNativeBinding,
} from '../../src/native/binding.js';
import { resolveRequiredNativeAddonPath } from './_addon.js';

describe('native-core compiled addon binding', () => {
    test('loads compiled luker_native.node and advertises ABI, version, ping, and all five capabilities', () => {
        const addonPath = resolveRequiredNativeAddonPath();
        const binding = resolveNativeBinding({
            env: { LUKER_NATIVE_ADDON: addonPath },
        });
        expect(binding).not.toBeNull();
        expect(binding.abiVersion).toBe(EXPECTED_NATIVE_ABI_VERSION);
        expect(typeof binding.version).toBe('string');
        expect(binding.version.length).toBeGreaterThan(0);
        expect(binding.ping()).toBe('pong');
        expect(binding.capabilities).toEqual({
            sqlite: true,
            json: true,
            image: true,
            tokenizer: true,
            git: true,
        });
    });
});
