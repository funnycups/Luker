// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, jest, test } from '@jest/globals';
import { createTtsProviderRegistry } from '../../public/scripts/extensions/tts/provider-registry.js';

describe('createTtsProviderRegistry', () => {
    test('lists built-in names without invoking loaders and caches resolved classes', async () => {
        class AlphaProvider {}
        class BetaProvider {}
        const loadAlpha = jest.fn(async () => AlphaProvider);
        const loadBeta = jest.fn(async () => BetaProvider);

        const registry = createTtsProviderRegistry({
            Alpha: loadAlpha,
            Beta: loadBeta,
        });

        expect(registry.listNames()).toEqual(['Alpha', 'Beta']);
        expect(registry.has('Alpha')).toBe(true);
        expect(registry.has('Missing')).toBe(false);
        expect(loadAlpha).not.toHaveBeenCalled();
        expect(loadBeta).not.toHaveBeenCalled();

        // Concurrent resolutions deduplicate into a single loader call
        const [first, second] = await Promise.all([
            registry.resolve('Alpha'),
            registry.resolve('Alpha'),
        ]);
        expect(first).toBe(AlphaProvider);
        expect(second).toBe(AlphaProvider);
        expect(loadAlpha).toHaveBeenCalledTimes(1);
        expect(loadBeta).not.toHaveBeenCalled();

        // Subsequent resolution returns cached class without re-invoking loader
        expect(await registry.resolve('Alpha')).toBe(AlphaProvider);
        expect(loadAlpha).toHaveBeenCalledTimes(1);
        expect(await registry.resolve('Missing')).toBeNull();
    });

    test('does not cache rejected loads so retries succeed', async () => {
        class RecoverableProvider {}
        let attempts = 0;
        const loader = jest.fn(async () => {
            attempts += 1;
            if (attempts === 1) {
                throw new Error('network hiccup');
            }
            return RecoverableProvider;
        });

        const registry = createTtsProviderRegistry({ Flaky: loader });
        await expect(registry.resolve('Flaky')).rejects.toThrow('network hiccup');
        expect(await registry.resolve('Flaky')).toBe(RecoverableProvider);
        expect(loader).toHaveBeenCalledTimes(2);
    });

    test('rejects invalid module exports and supports custom registration and unregistration', async () => {
        class CustomProvider {}
        const registry = createTtsProviderRegistry({
            Broken: async () => null,
            BuiltIn: async () => CustomProvider,
        });

        await expect(registry.resolve('Broken')).rejects.toThrow('did not export a valid provider class');

        expect(() => registry.register('', CustomProvider)).toThrow('not a valid string');
        expect(() => registry.register('Invalid', /** @type {any} */ ({}))).toThrow('not a valid provider class');
        expect(() => registry.register('BuiltIn', CustomProvider)).toThrow('already registered');

        registry.register('Custom', CustomProvider);
        expect(registry.listNames()).toEqual(['Broken', 'BuiltIn', 'Custom']);
        expect(await registry.resolve('Custom')).toBe(CustomProvider);

        expect(registry.unregister('Custom')).toBe(true);
        expect(registry.unregister('Custom')).toBe(false);
        expect(registry.has('Custom')).toBe(false);
        expect(await registry.resolve('Custom')).toBeNull();
    });

    test('drops in-flight built-in load if unregistered before resolution', async () => {
        class LateProvider {}
        let finishLoad;
        const registry = createTtsProviderRegistry({
            Late: () => new Promise((resolve) => { finishLoad = resolve; }),
        });

        const loadPromise = registry.resolve('Late');
        expect(registry.unregister('Late')).toBe(true);
        finishLoad(LateProvider);

        expect(await loadPromise).toBeNull();
        expect(registry.has('Late')).toBe(false);
    });
});
