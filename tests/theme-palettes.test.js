import { describe, expect, test } from '@jest/globals';

import {
    THEME_PALETTES_STORAGE_KEY,
    getSavedThemePaletteMode,
    normalizeThemePalettes,
    resolveThemePaletteId,
    saveThemePaletteMode,
} from '../public/scripts/theme-palettes.js';

const LENS_THEME = {
    palettes: {
        default: 'auto',
        auto: { dark: 'night', light: 'mist' },
        items: [
            { id: 'night', label: 'Night', title: 'Night Sky', theme_color: '#07090f' },
            { id: 'mist', label: 'Mist', title: 'Morning Mist', theme_color: '#e8ecf3' },
            { id: 'ink', label: 'Ink', title: 'Ink Black', theme_color: '#0b0c10' },
            { id: 'paper', label: 'Paper', title: 'Warm Paper', theme_color: '#f5f2eb' },
        ],
    },
};

function createMemoryStorage() {
    const store = new Map();
    return {
        getItem: (key) => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => { store.set(key, String(value)); },
        removeItem: (key) => { store.delete(key); },
    };
}

describe('Declarative theme palettes & built-in Lens theme', () => {
    test('normalizeThemePalettes validates structure, deduplicates IDs, and rejects unsafe CSS values', () => {
        expect(normalizeThemePalettes(null)).toBeNull();
        expect(normalizeThemePalettes({})).toBeNull();
        expect(normalizeThemePalettes({ items: [{ id: 'only', label: 'Only' }] })).toBeNull();

        const normalized = normalizeThemePalettes({
            default: 'missing',
            auto: { dark: 'dusk', light: 'unknown' },
            items: [
                { id: 'bad id!', label: 'Bad' },
                { id: 'dusk', label: 'Dusk', theme_color: '#112233', swatch: 'url(https://evil.example/a.png)' },
                { id: 'dusk', label: 'Duplicate' },
                { id: 'dawn', label: 'Dawn', title: 'Morning Dawn', theme_color: 'rgb(240, 244, 250)', swatch: 'linear-gradient(90deg, #fff, #ddd)' },
            ],
        });

        expect(normalized).toEqual({
            default: 'dusk',
            items: [
                { id: 'dusk', label: 'Dusk', title: 'Dusk', theme_color: '#112233' },
                { id: 'dawn', label: 'Dawn', title: 'Morning Dawn', theme_color: 'rgb(240, 244, 250)', swatch: 'linear-gradient(90deg, #fff, #ddd)' },
            ],
        });
        expect(normalized.auto).toBeUndefined();
    });

    test('resolveThemePaletteId handles explicit IDs, auto mode, missing auto config, and invalid fallbacks', () => {
        const lensConfig = normalizeThemePalettes(LENS_THEME.palettes);
        expect(resolveThemePaletteId(lensConfig, 'night', false)).toBe('night');
        expect(resolveThemePaletteId(lensConfig, 'mist', true)).toBe('mist');
        expect(resolveThemePaletteId(lensConfig, 'ink', false)).toBe('ink');
        expect(resolveThemePaletteId(lensConfig, 'paper', true)).toBe('paper');
        expect(resolveThemePaletteId(lensConfig, 'auto', true)).toBe('night');
        expect(resolveThemePaletteId(lensConfig, 'auto', false)).toBe('mist');
        expect(resolveThemePaletteId(lensConfig, 'invalid', false)).toBe('mist');
        expect(resolveThemePaletteId(lensConfig, null, true)).toBe('night');

        const autoWithoutConfig = normalizeThemePalettes({
            default: 'auto',
            items: [
                { id: 'warm', label: 'Warm' },
                { id: 'cool', label: 'Cool' },
            ],
        });
        expect(autoWithoutConfig.default).toBe('warm');
        expect(resolveThemePaletteId(autoWithoutConfig, 'auto', false)).toBe('warm');
        expect(resolveThemePaletteId(autoWithoutConfig, 'cool', false)).toBe('cool');
    });

    test('storage helpers isolate saved palette preferences per theme and ignore invalid modes', () => {
        const storage = createMemoryStorage();
        const lensConfig = normalizeThemePalettes(LENS_THEME.palettes);
        const customConfig = normalizeThemePalettes({
            default: 'slate',
            items: [
                { id: 'slate', label: 'Slate' },
                { id: 'sand', label: 'Sand' },
            ],
        });

        expect(getSavedThemePaletteMode('Lens', lensConfig, storage)).toBe('auto');
        saveThemePaletteMode('Lens', 'ink', lensConfig, storage);
        saveThemePaletteMode('CustomTheme', 'sand', customConfig, storage);
        saveThemePaletteMode('Lens', 'bogus', lensConfig, storage);
        saveThemePaletteMode('CustomTheme', 'auto', customConfig, storage);

        expect(getSavedThemePaletteMode('Lens', lensConfig, storage)).toBe('ink');
        expect(getSavedThemePaletteMode('CustomTheme', customConfig, storage)).toBe('sand');
        expect(JSON.parse(storage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({
            Lens: 'ink',
            CustomTheme: 'sand',
        });
    });
});
