/** @jest-environment jsdom */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    THEME_APPEARANCE_DRAWER_ID,
    THEME_TYPOGRAPHY_ACTIVE_CLASS,
    THEME_TYPOGRAPHY_RESET_BTN_ID,
    THEME_TYPOGRAPHY_SECTION_ID,
    __resetThemeTypographyForTests,
    hasActiveTypographyOverride,
    initThemeTypography,
    normalizeThemeTypography,
    refreshTypographySizeReadout,
    resetThemeTypography,
    syncThemeAppearanceDrawerVisibility,
    syncThemeTypography,
} from '../public/scripts/theme-typography.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LENS_THEME = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'default/content/themes/Lens.json'), 'utf8'));
const PALETTES_CSS = fs.readFileSync(path.join(REPO_ROOT, 'public/css/theme-palettes.css'), 'utf8');

function mountAppearanceDrawer({ fontHidden = false, perfHidden = false } = {}) {
    document.body.innerHTML = `
        <div id="${THEME_APPEARANCE_DRAWER_ID}" class="inline-drawer" hidden>
            <div class="inline-drawer-toggle inline-drawer-header">
                <b><span data-i18n="Reading & Appearance">Reading & Appearance</span></b>
                <span id="theme-appearance-badge" hidden></span>
                <div class="fa-solid fa-circle-chevron-down inline-drawer-icon down"></div>
            </div>
            <div class="inline-drawer-content">
                <div id="theme-appearance-panel">
                    <section id="theme-font-section" data-appearance-slot="font" class="theme-appearance-section"${fontHidden ? ' hidden' : ''}></section>
                    <section id="${THEME_TYPOGRAPHY_SECTION_ID}" data-appearance-slot="typography" class="theme-appearance-section" hidden></section>
                    <section id="theme-performance-section" data-appearance-slot="performance" class="theme-appearance-section"${perfHidden ? ' hidden' : ''}></section>
                </div>
            </div>
        </div>
    `;
}

describe('Declarative theme typography controller & theme-palettes.css redlines', () => {
    beforeEach(() => {
        __resetThemeTypographyForTests();
        document.documentElement.className = '';
        document.documentElement.style.cssText = '';
        mountAppearanceDrawer();
    });

    afterEach(() => {
        __resetThemeTypographyForTests();
        document.documentElement.style.cssText = '';
    });

    test('normalizeThemeTypography validates Lens declaration, shorthand true, and rejects unsafe css_var/units', () => {
        expect(normalizeThemeTypography(null)).toBeNull();
        expect(normalizeThemeTypography({})).toBeNull();

        const lensNorm = normalizeThemeTypography(LENS_THEME.typography);
        expect(lensNorm).toEqual({
            font_size_offset: {
                css_var: '--lt-size',
                mode: 'main_font_offset_px',
                default: 0,
                min: -3,
                max: 9,
                step: 0.5,
                clamp_min_px: 11,
                clamp_max_px: 28,
            },
            font_weight: {
                css_var: '--lt-weight',
                default: 400,
                options: [300, 400, 500],
            },
            line_height: {
                css_var: '--lt-line',
                default: 2.1,
                min: 1.3,
                max: 2.6,
                step: 0.05,
                unit: '',
            },
            para_spacing: {
                css_var: '--lt-para',
                default: 1,
                min: 0.3,
                max: 2,
                step: 0.1,
                unit: 'em',
            },
        });

        const shorthand = normalizeThemeTypography(true);
        expect(shorthand.font_weight.css_var).toBe('--luker-reading-weight');
        expect(shorthand.line_height.css_var).toBe('--luker-reading-line-height');
        expect(shorthand.font_size_offset.css_var).toBe('--luker-reading-size');
        expect(shorthand.para_spacing.css_var).toBe('--luker-reading-para-spacing');

        // Reject unsafe CSS variable names and invalid units/options
        expect(normalizeThemeTypography({
            font_weight: { css_var: '--bad;color:red', options: [300, 400] },
            para_spacing: { css_var: '--ok', unit: 'url(evil)' },
            line_height: { css_var: 'not-a-var', min: 1.2, max: 2.0 },
        })).toBeNull();
    });

    test('renders controls for Lens, injects sparse :root variables without touching defaults, and updates size readout with --fontScale', () => {
        const store = {};
        const onBadgeChange = jest.fn();
        const patchOverride = jest.fn((key, patch) => {
            store[key] = { ...(store[key] || {}), ...patch };
            if (store[key].typography === null) delete store[key].typography;
        });

        initThemeTypography({
            getOverride: (key) => store[key],
            patchOverride,
            onBadgeChange,
            translate: (text, i18nKey) => {
                const map = {
                    'Reading Typography': '阅读排版',
                    'Reading Font Size': '正文字号',
                    'Font Weight': '正文字重',
                    font_weight_light: '细',
                    font_weight_regular: '常规',
                    font_weight_medium: '偏粗',
                    'Line Height': '正文行距',
                    'Paragraph Spacing': '段落间距',
                    Default: '默认',
                };
                return (i18nKey && map[i18nKey]) || map[text] || text;
            },
        });

        document.documentElement.style.setProperty('--fontScale', '1.01');
        expect(syncThemeTypography('Lens', LENS_THEME.typography)).toBe(true);

        const section = document.getElementById(THEME_TYPOGRAPHY_SECTION_ID);
        const drawer = document.getElementById(THEME_APPEARANCE_DRAWER_ID);
        const resetBtn = /** @type {HTMLButtonElement} */ (document.getElementById(THEME_TYPOGRAPHY_RESET_BTN_ID));

        expect(section.hidden).toBe(false);
        expect(drawer.hidden).toBe(false);
        expect(document.documentElement.classList.contains(THEME_TYPOGRAPHY_ACTIVE_CLASS)).toBe(true);
        expect(resetBtn.disabled).toBe(true);
        expect(hasActiveTypographyOverride('Lens')).toBe(false);

        // At defaults, NO --lt-* inline properties should be injected
        expect(document.documentElement.style.getPropertyValue('--lt-size')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-line')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-para')).toBe('');

        // Size readout reflects --fontScale * 15px (15.15 -> 15.2px)
        const sizeReadout = section.querySelector('[data-typography-readout="font_size_offset"]');
        expect(sizeReadout.textContent).toBe('15.2px · 默认');

        // Weight labels use dedicated i18n keys (细 / 常规 / 偏粗)
        const weightLabels = Array.from(section.querySelectorAll('.theme-weight-label')).map((el) => el.textContent);
        expect(weightLabels).toEqual(['细', '常规', '偏粗']);

        // Select weight 300
        const lightBtn = section.querySelector('.theme-weight-item[data-weight="300"]');
        lightBtn.click();
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('300');
        expect(resetBtn.disabled).toBe(false);
        expect(hasActiveTypographyOverride('Lens')).toBe(true);
        expect(patchOverride).toHaveBeenLastCalledWith('Lens', { typography: { font_weight: 300 } });

        // Drag font_size_offset to +2 on input (live CSS, no persist yet) then change (persist)
        const sizeSlider = /** @type {HTMLInputElement} */ (section.querySelector('input[data-typography-key="font_size_offset"]'));
        sizeSlider.value = '2';
        sizeSlider.dispatchEvent(new Event('input', { bubbles: true }));
        expect(document.documentElement.style.getPropertyValue('--lt-size')).toBe('clamp(11px, calc(var(--mainFontSize) + 2px), 28px)');
        expect(sizeReadout.textContent).toBe('17.2px (+2)');
        expect(patchOverride).toHaveBeenCalledTimes(1);

        sizeSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(patchOverride).toHaveBeenLastCalledWith('Lens', {
            typography: { font_size_offset: 2, font_weight: 300 },
        });

        // Negative offset uses clean subtraction syntax
        sizeSlider.value = '-1.5';
        sizeSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(document.documentElement.style.getPropertyValue('--lt-size')).toBe('clamp(11px, calc(var(--mainFontSize) - 1.5px), 28px)');
        expect(sizeReadout.textContent).toBe('13.7px (-1.5)');

        // External font_scale update refreshes live px readout without overriding offset
        document.documentElement.style.setProperty('--fontScale', '1.2');
        refreshTypographySizeReadout();
        expect(sizeReadout.textContent).toBe('16.5px (-1.5)');

        // Update line_height and para_spacing
        const lineSlider = /** @type {HTMLInputElement} */ (section.querySelector('input[data-typography-key="line_height"]'));
        lineSlider.value = '1.75';
        lineSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(document.documentElement.style.getPropertyValue('--lt-line')).toBe('1.75');

        const paraSlider = /** @type {HTMLInputElement} */ (section.querySelector('input[data-typography-key="para_spacing"]'));
        paraSlider.value = '0.6';
        paraSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(document.documentElement.style.getPropertyValue('--lt-para')).toBe('0.6em');

        // Reset clears all injected :root vars, restores defaults, and clears sparse override
        expect(resetThemeTypography()).toBe(true);
        expect(document.documentElement.style.getPropertyValue('--lt-size')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-line')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-para')).toBe('');
        expect(resetBtn.disabled).toBe(true);
        expect(hasActiveTypographyOverride('Lens')).toBe(false);
        expect(patchOverride).toHaveBeenLastCalledWith('Lens', { typography: null });
    });

    test('switching away from Lens to non-typography theme clears all injected CSS variables with zero residue', () => {
        const store = {
            Lens: {
                typography: {
                    font_size_offset: 2.5,
                    font_weight: 500,
                    line_height: 1.65,
                    para_spacing: 0.5,
                },
            },
        };
        initThemeTypography({ getOverride: (key) => store[key] });

        syncThemeTypography('Lens', LENS_THEME.typography);
        expect(document.documentElement.style.getPropertyValue('--lt-size')).toContain('+ 2.5px');
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('500');
        expect(document.documentElement.style.getPropertyValue('--lt-line')).toBe('1.65');
        expect(document.documentElement.style.getPropertyValue('--lt-para')).toBe('0.5em');

        // Switch to Azure (no typography declaration)
        expect(syncThemeTypography('Azure', null)).toBe(false);
        expect(document.documentElement.classList.contains(THEME_TYPOGRAPHY_ACTIVE_CLASS)).toBe(false);
        expect(document.documentElement.style.getPropertyValue('--lt-size')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-line')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--lt-para')).toBe('');
        expect(document.getElementById(THEME_TYPOGRAPHY_SECTION_ID).hidden).toBe(true);
        // Drawer remains visible because font & performance slots are visible
        expect(document.getElementById(THEME_APPEARANCE_DRAWER_ID).hidden).toBe(false);

        // Switching back to Lens restores saved overrides cleanly
        expect(syncThemeTypography('Lens', LENS_THEME.typography)).toBe(true);
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('500');
        expect(document.documentElement.style.getPropertyValue('--lt-line')).toBe('1.65');
    });

    test('syncThemeAppearanceDrawerVisibility hides drawer only when every slot is hidden', () => {
        mountAppearanceDrawer({ fontHidden: true, perfHidden: true });
        expect(syncThemeAppearanceDrawerVisibility()).toBe(false);
        expect(document.getElementById(THEME_APPEARANCE_DRAWER_ID).hidden).toBe(true);

        syncThemeTypography('Lens', LENS_THEME.typography);
        expect(document.getElementById(THEME_APPEARANCE_DRAWER_ID).hidden).toBe(false);

        syncThemeTypography('Azure', null);
        expect(document.getElementById(THEME_APPEARANCE_DRAWER_ID).hidden).toBe(true);
    });

    test('weight radiogroup supports Arrow/Home/End keyboard navigation with roving tabindex', () => {
        syncThemeTypography('Lens', LENS_THEME.typography);
        const section = document.getElementById(THEME_TYPOGRAPHY_SECTION_ID);
        const buttons = Array.from(section.querySelectorAll('.theme-weight-item'));

        expect(buttons[1].getAttribute('aria-checked')).toBe('true');
        expect(buttons[1].getAttribute('tabindex')).toBe('0');

        buttons[1].focus();
        buttons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        expect(document.activeElement).toBe(buttons[0]);
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('300');

        buttons[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        expect(document.activeElement).toBe(buttons[2]);
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('500');

        buttons[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        expect(document.activeElement).toBe(buttons[0]);
        expect(document.documentElement.style.getPropertyValue('--lt-weight')).toBe('300');
    });

    test('theme-palettes.css and theme scripts obey hard performance/compatibility redlines', () => {
        const palettesJs = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/theme-palettes.js'), 'utf8');
        const typographyJs = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/theme-typography.js'), 'utf8');

        expect(PALETTES_CSS).not.toMatch(/@import/i);
        expect(PALETTES_CSS).not.toMatch(/:has\s*\(/i);
        expect(PALETTES_CSS).not.toMatch(/scrollbar-color|scrollbar-width/i);
        expect(PALETTES_CSS).toContain('repeat(min(var(--theme-palette-columns, 5), 5), minmax(0, 1fr))');
        expect(PALETTES_CSS).toContain('::-webkit-slider-runnable-track');
        expect(PALETTES_CSS).toContain('::-moz-range-track');
        expect(PALETTES_CSS).toContain('#theme-font-section select');
        expect(PALETTES_CSS).toContain('min-height: 44px');
        expect(palettesJs).not.toMatch(/removeAttribute\s*\(\s*['"]data-i18n['"]\s*\)/);
        expect(typographyJs).not.toMatch(/removeAttribute\s*\(\s*['"]data-i18n['"]\s*\)/);
    });
});
