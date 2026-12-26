/** @jest-environment jsdom */

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    THEME_PALETTES_STORAGE_KEY,
    THEME_PALETTE_CURRENT_NAME_ID,
    THEME_PALETTE_ROW_ID,
    THEME_PALETTE_STRIP_ID,
    applyThemePalette,
    getActiveThemePaletteColor,
    getSavedThemePaletteMode,
    initThemePalettes,
    normalizeThemePalettes,
    resolveThemePaletteId,
    saveThemePaletteMode,
    syncThemePalettes,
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

function installMatchMediaStub(initialDark = true) {
    let prefersDark = initialDark;
    const listeners = new Set();
    const mediaQueryList = {
        get matches() { return prefersDark; },
        addEventListener: (_type, fn) => listeners.add(fn),
        removeEventListener: (_type, fn) => listeners.delete(fn),
    };

    Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: () => mediaQueryList,
    });

    return {
        setPrefersDark(nextDark) {
            prefersDark = Boolean(nextDark);
            for (const fn of listeners) fn({ matches: prefersDark });
        },
        listenerCount: () => listeners.size,
    };
}

function mountSettingsPaletteSkeleton() {
    document.body.innerHTML = `
        <div id="UI-presets-block">
            <select id="themes"></select>
            <div id="${THEME_PALETTE_ROW_ID}" class="theme-palette-row" hidden>
                <div class="theme-palette-row-header">
                    <span class="theme-palette-row-label" data-i18n="Theme palette">Theme palette</span>
                    <span id="${THEME_PALETTE_CURRENT_NAME_ID}" class="theme-palette-row-current"></span>
                </div>
                <div id="${THEME_PALETTE_STRIP_ID}" role="radiogroup" aria-label="Theme palette" data-i18n="[aria-label]Theme palette"></div>
            </div>
        </div>
        <div id="options"><div class="options-content"><a>Item</a></div></div>
        <div id="chat"></div>
    `;
}

describe('Declarative theme palettes & built-in Lens theme', () => {
    let mediaStub;

    beforeEach(() => {
        localStorage.clear();
        document.documentElement.className = '';
        delete document.documentElement.dataset.themePalette;
        document.head.innerHTML = '<meta name="theme-color" content="#333">';
        mountSettingsPaletteSkeleton();
        mediaStub = installMatchMediaStub(true);
        initThemePalettes({
            onPaletteChange: null,
            translate: null,
            readSavedMode: null,
            writeSavedMode: null,
        });
        syncThemePalettes('', null, { notify: false });
    });

    afterEach(() => {
        initThemePalettes({
            onPaletteChange: null,
            translate: null,
            readSavedMode: null,
            writeSavedMode: null,
        });
        syncThemePalettes('', null, { notify: false });
        localStorage.clear();
    });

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
        const lensConfig = normalizeThemePalettes(LENS_THEME.palettes);
        const customConfig = normalizeThemePalettes({
            default: 'slate',
            items: [
                { id: 'slate', label: 'Slate' },
                { id: 'sand', label: 'Sand' },
            ],
        });

        expect(getSavedThemePaletteMode('Lens', lensConfig, localStorage)).toBe('auto');
        saveThemePaletteMode('Lens', 'ink', lensConfig, localStorage);
        saveThemePaletteMode('CustomTheme', 'sand', customConfig, localStorage);
        saveThemePaletteMode('Lens', 'bogus', lensConfig, localStorage);
        saveThemePaletteMode('CustomTheme', 'auto', customConfig, localStorage);

        expect(getSavedThemePaletteMode('Lens', lensConfig, localStorage)).toBe('ink');
        expect(getSavedThemePaletteMode('CustomTheme', customConfig, localStorage)).toBe('sand');
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({
            Lens: 'ink',
            CustomTheme: 'sand',
        });
    });

    test('synced overrides take precedence over localStorage, migrate non-default legacy keys once, and clear sparsely on default', () => {
        const syncedStore = {};
        const writeSavedMode = jest.fn((key, mode) => {
            if (mode === null) {
                delete syncedStore[key];
            } else {
                syncedStore[key] = mode;
            }
        });
        const readSavedMode = jest.fn((key) => syncedStore[key] ?? null);

        initThemePalettes({ readSavedMode, writeSavedMode });

        // 1. Legacy bare localStorage key migrates once into synced store & disambiguated key without deleting bare key
        localStorage.setItem(THEME_PALETTES_STORAGE_KEY, JSON.stringify({ Lens: 'paper' }));
        syncThemePalettes('builtin:Lens', LENS_THEME.palettes, { legacyThemeName: 'Lens' });

        expect(document.documentElement.dataset.themePalette).toBe('paper');
        expect(writeSavedMode).toHaveBeenCalledWith('builtin:Lens', 'paper');
        expect(syncedStore['builtin:Lens']).toBe('paper');
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))).toEqual({
            Lens: 'paper',
            'builtin:Lens': 'paper',
        });

        // 2. Synced value overrides stale localStorage mirror when changed on another device
        writeSavedMode.mockClear();
        syncedStore['builtin:Lens'] = 'ink';
        localStorage.setItem(THEME_PALETTES_STORAGE_KEY, JSON.stringify({ Lens: 'paper', 'builtin:Lens': 'mist' }));

        syncThemePalettes('builtin:Lens', LENS_THEME.palettes, { legacyThemeName: 'Lens' });
        expect(document.documentElement.dataset.themePalette).toBe('ink');
        expect(writeSavedMode).not.toHaveBeenCalled();
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))['builtin:Lens']).toBe('ink');

        // 3. Selecting a non-default mode writes both synced store and local mirror
        document.querySelector('.theme-palette-item[data-mode="mist"]').click();
        expect(writeSavedMode).toHaveBeenCalledWith('builtin:Lens', 'mist');
        expect(syncedStore['builtin:Lens']).toBe('mist');
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))['builtin:Lens']).toBe('mist');

        // 4. Selecting the theme default clears the synced override sparsely while keeping local mirror at default
        writeSavedMode.mockClear();
        document.querySelector('.theme-palette-item[data-mode="auto"]').click();
        expect(writeSavedMode).toHaveBeenCalledWith('builtin:Lens', null);
        expect(syncedStore['builtin:Lens']).toBeUndefined();
        expect(JSON.parse(localStorage.getItem(THEME_PALETTES_STORAGE_KEY))['builtin:Lens']).toBe('auto');

        // 5. Reloading with default mirrored locally does not re-import legacy bare key or dirty synced store
        writeSavedMode.mockClear();
        syncThemePalettes('builtin:Lens', LENS_THEME.palettes, { legacyThemeName: 'Lens' });
        expect(document.documentElement.dataset.themePalette).toBe('night');
        expect(writeSavedMode).not.toHaveBeenCalled();
    });

    test('supports arbitrary third-party themes with custom palette counts and escapes semicolons in data-i18n', () => {
        const thirdPartyPalettes = {
            default: 'forest',
            items: [
                { id: 'forest', label: 'Forest; Deep', title: 'Deep; Forest', theme_color: '#102018' },
                { id: 'amber', label: 'Amber', theme_color: '#2b1e10' },
            ],
        };

        expect(syncThemePalettes('Woodland', thirdPartyPalettes)).toBe(true);
        const strip = document.getElementById(THEME_PALETTE_STRIP_ID);
        expect(strip.style.getPropertyValue('--theme-palette-columns')).toBe('2');

        const buttons = strip.querySelectorAll('.theme-palette-item');
        expect(buttons).toHaveLength(2);
        expect(buttons[0].getAttribute('data-i18n')).toBe('[title]Deep\\; Forest');
        expect(buttons[0].querySelector('span[data-i18n]').getAttribute('data-i18n')).toBe('Forest\\; Deep');
        expect(document.documentElement.dataset.themePalette).toBe('forest');
        expect(getActiveThemePaletteColor()).toBe('#102018');
    });

    test('auto mode tracks prefers-color-scheme changes and updates current label + callback', () => {
        const onPaletteChange = jest.fn();
        initThemePalettes({ onPaletteChange });
        syncThemePalettes('Lens', LENS_THEME.palettes);

        const autoBtn = document.querySelector('.theme-palette-item[data-mode="auto"]');
        autoBtn.click();
        expect(document.documentElement.dataset.themePalette).toBe('night');
        expect(document.getElementById(THEME_PALETTE_CURRENT_NAME_ID).textContent).toBe('Follow System · Night');
        expect(getActiveThemePaletteColor()).toBe('#07090f');

        mediaStub.setPrefersDark(false);
        expect(document.documentElement.dataset.themePalette).toBe('mist');
        expect(document.getElementById(THEME_PALETTE_CURRENT_NAME_ID).textContent).toBe('Follow System · Mist');
        expect(getActiveThemePaletteColor()).toBe('#e8ecf3');
        expect(onPaletteChange).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'mist', theme_color: '#e8ecf3' }), 'auto');
    });

    test('does not silently swallow errors thrown by onPaletteChange callback', () => {
        initThemePalettes({
            onPaletteChange: () => {
                throw new Error('bridge exploded');
            },
        });

        expect(() => syncThemePalettes('Lens', LENS_THEME.palettes)).toThrow('bridge exploded');
        expect(() => applyThemePalette('mist', { notify: true })).toThrow('bridge exploded');
    });
});
