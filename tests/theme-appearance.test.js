/** @jest-environment jsdom */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    FONT_PRESETS,
    READING_ROLES,
    THEME_APPEARANCE_BADGE_ID,
    THEME_APPEARANCE_DRAWER_ID,
    THEME_APPEARANCE_PANEL_ID,
    THEME_APPEARANCE_RESET_BTN_ID,
    THEME_MANAGE_FONTS_BTN_ID,
    THEME_READING_PREVIEW_ID,
    THEME_READING_ROLE_RESET_BTN_ID,
    hasActiveAppearanceOverride,
    initThemeAppearance,
    normalizeFontOverride,
    normalizeReadingRoleOverride,
    normalizeTypographyOverride,
    refreshTypographySizeReadout,
    resetReadingRoleAppearance,
    resetThemeAppearance,
    sanitizeCustomFontName,
    syncThemeAppearance,
} from '../public/scripts/theme-appearance.js';
import {
    initFontLibrary,
    loadUserFonts,
    resetFontLibraryForTests,
} from '../public/scripts/font-library.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function mountAppearanceDrawer() {
    document.body.innerHTML = `
        <div id="${THEME_APPEARANCE_DRAWER_ID}" class="inline-drawer" hidden>
            <div class="inline-drawer-toggle inline-drawer-header">
                <b><span data-i18n="Reading & Appearance">Reading &amp; Appearance</span></b>
                <span id="${THEME_APPEARANCE_BADGE_ID}" hidden></span>
                <div class="fa-solid fa-circle-chevron-down inline-drawer-icon down"></div>
            </div>
            <div class="inline-drawer-content">
                <div id="${THEME_APPEARANCE_PANEL_ID}"></div>
            </div>
        </div>
    `;
}

function createOverrideStore(initial = {}) {
    const store = JSON.parse(JSON.stringify(initial));
    const getOverride = jest.fn((key) => store[key]);
    const patchOverride = jest.fn((key, patch) => {
        if (!key) return;
        const next = { ...(store[key] || {}), ...patch };
        for (const k of Object.keys(next)) {
            if (next[k] === undefined || next[k] === null) delete next[k];
        }
        if (Object.keys(next).length === 0) {
            delete store[key];
        } else {
            store[key] = next;
        }
    });
    return { store, getOverride, patchOverride };
}

describe('Per-theme UI font, reading font, and reading typography overrides', () => {
    beforeEach(() => {
        resetFontLibraryForTests();
        initThemeAppearance({
            getOverride: null,
            patchOverride: null,
            onUiFontChange: null,
            translate: null,
            openFontManager: null,
        });
        syncThemeAppearance('');
        document.documentElement.style.cssText = '';
        mountAppearanceDrawer();
    });

    afterEach(() => {
        resetFontLibraryForTests();
        initThemeAppearance({
            getOverride: null,
            patchOverride: null,
            onUiFontChange: null,
            translate: null,
            openFontManager: null,
        });
        syncThemeAppearance('');
        document.documentElement.style.cssText = '';
    });

    test('FONT_PRESETS only ships local system stacks, same-origin built-in fonts, and custom local input', () => {
        expect(FONT_PRESETS.map((p) => p.id)).toEqual([
            'sys-sans',
            'sys-serif',
            'sys-kaiti',
            'sys-mono',
            'builtin-noto-sans',
            'builtin-noto-mono',
            'custom-local',
        ]);
        for (const preset of FONT_PRESETS) {
            expect(preset.stylesheetUrl).toBeUndefined();
            if (preset.stack) {
                expect(preset.stack).not.toMatch(/@import|url\s*\(/i);
            }
        }
    });

    test('sanitizeCustomFontName accepts valid English/CJK names and rejects CSS injection tokens and keywords', () => {
        expect(sanitizeCustomFontName('LXGW WenKai')).toBe('LXGW WenKai');
        expect(sanitizeCustomFontName('  "Source Han   Serif SC"  ')).toBe('Source Han Serif SC');
        expect(sanitizeCustomFontName('\'霞鹜文楷\'')).toBe('霞鹜文楷');
        expect(sanitizeCustomFontName('MiSans_VF-1.0')).toBe('MiSans_VF-1.0');

        expect(sanitizeCustomFontName('')).toBe('');
        expect(sanitizeCustomFontName('   ')).toBe('');
        expect(sanitizeCustomFontName(null)).toBe('');
        expect(sanitizeCustomFontName('foo; background: red')).toBe('');
        expect(sanitizeCustomFontName('url(https://evil.example/font.woff2)')).toBe('');
        expect(sanitizeCustomFontName('@import "https://evil.example/a.css"')).toBe('');
        expect(sanitizeCustomFontName('expression(alert(1))')).toBe('');
        expect(sanitizeCustomFontName('Foo"Bar')).toBe('');
        expect(sanitizeCustomFontName('Foo\\Bar')).toBe('');
        expect(sanitizeCustomFontName('FontA, sans-serif')).toBe('');
        expect(sanitizeCustomFontName('inherit')).toBe('');
        expect(sanitizeCustomFontName('none')).toBe('');
    });

    test('normalizers treat null, empty strings, booleans, and defaults as inactive rather than zero', () => {
        expect(normalizeFontOverride(null, 'theme')).toEqual({ preset: 'theme', custom_family: '' });
        expect(normalizeFontOverride({ preset: 'unknown' }, 'inherit')).toEqual({ preset: 'inherit', custom_family: '' });
        expect(normalizeFontOverride({ preset: 'custom-local', custom_family: 'bad;css' }, 'theme')).toEqual({
            preset: 'custom-local',
            custom_family: '',
        });

        expect(normalizeTypographyOverride({
            font_size_offset: null,
            font_weight: '',
            line_height: false,
            para_spacing: '',
        })).toEqual({
            font_size_offset: null,
            font_weight: null,
            line_height: null,
            para_spacing: null,
        });

        expect(normalizeTypographyOverride({
            font_size_offset: 0,
            font_weight: 450,
            line_height: 1.75,
            para_spacing: 0.9,
        })).toEqual({
            font_size_offset: null,
            font_weight: null,
            line_height: 1.75,
            para_spacing: 0.9,
        });
    });

    test('keeps UI font and reading font orthogonal, injects zero defaults, and isolates overrides per theme', () => {
        const { store, getOverride, patchOverride } = createOverrideStore();
        const onUiFontChange = jest.fn();

        initThemeAppearance({ getOverride, patchOverride, onUiFontChange });
        syncThemeAppearance('Lens');

        const drawer = document.getElementById(THEME_APPEARANCE_DRAWER_ID);
        const badge = document.getElementById(THEME_APPEARANCE_BADGE_ID);
        const resetBtn = /** @type {HTMLButtonElement} */ (document.getElementById(THEME_APPEARANCE_RESET_BTN_ID));
        const uiSelect = /** @type {HTMLSelectElement} */ (document.getElementById('theme_ui_font_preset'));
        const readingSelect = /** @type {HTMLSelectElement} */ (document.getElementById('theme_reading_font_preset'));
        const readingCustom = /** @type {HTMLInputElement} */ (document.getElementById('theme_reading_font_custom'));
        const readingStatus = document.getElementById('theme_reading_font_status');

        expect(drawer.hidden).toBe(false);
        expect(badge.hidden).toBe(true);
        expect(resetBtn.disabled).toBe(true);
        expect(document.documentElement.hasAttribute('data-ui-font')).toBe(false);
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);

        // Select UI font -> sets data-ui-font and notifies composer layout, leaves reading font unset
        uiSelect.value = 'sys-sans';
        uiSelect.dispatchEvent(new Event('change'));
        expect(document.documentElement.getAttribute('data-ui-font')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-ui-font')).toContain('system-ui');
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);
        expect(onUiFontChange).toHaveBeenCalledTimes(1);
        expect(store.Lens).toEqual({ ui_font: { preset: 'sys-sans' } });
        expect(badge.hidden).toBe(false);
        expect(resetBtn.disabled).toBe(false);

        // Select separate custom local reading font
        readingSelect.value = 'custom-local';
        readingSelect.dispatchEvent(new Event('change'));
        expect(readingCustom.hidden).toBe(false);
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);

        // Reject unsafe input
        readingCustom.value = 'url(https://evil.example/x.woff2)';
        readingCustom.dispatchEvent(new Event('change'));
        expect(readingStatus.dataset.status).toBe('warn');
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);

        // Accept valid CJK local font and avoid duplicate persistence on unchanged commit
        patchOverride.mockClear();
        readingCustom.value = '"霞鹜文楷"';
        readingCustom.dispatchEvent(new Event('change'));
        expect(readingCustom.value).toBe('霞鹜文楷');
        expect(document.documentElement.getAttribute('data-reading-font')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-reading-font')).toContain('"霞鹜文楷"');
        expect(store.Lens).toEqual({
            ui_font: { preset: 'sys-sans' },
            reading_font: { preset: 'custom-local', custom_family: '霞鹜文楷' },
        });
        expect(patchOverride).toHaveBeenCalledTimes(1);

        // Committing the exact same custom font again must not trigger redundant persistence
        readingCustom.dispatchEvent(new Event('change'));
        expect(patchOverride).toHaveBeenCalledTimes(1);

        // Switch to Azure -> clears all root attributes & vars with zero residue
        syncThemeAppearance('Azure');
        expect(document.documentElement.hasAttribute('data-ui-font')).toBe(false);
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);
        expect(document.documentElement.style.getPropertyValue('--luker-ui-font')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--luker-reading-font')).toBe('');
        expect(uiSelect.value).toBe('theme');
        expect(readingSelect.value).toBe('inherit');
        expect(readingCustom.hidden).toBe(true);
        expect(badge.hidden).toBe(true);
        expect(hasActiveAppearanceOverride('Azure')).toBe(false);
        expect(hasActiveAppearanceOverride('Lens')).toBe(true);

        // Switch back to Lens -> restores both independent font overrides
        syncThemeAppearance('Lens');
        expect(uiSelect.value).toBe('sys-sans');
        expect(readingSelect.value).toBe('custom-local');
        expect(readingCustom.value).toBe('霞鹜文楷');
        expect(document.documentElement.getAttribute('data-ui-font')).toBe('custom');
        expect(document.documentElement.getAttribute('data-reading-font')).toBe('custom');
        expect(badge.hidden).toBe(false);
    });

    test('reading typography controls work on any theme, update size readout from --mainFontSize/--fontScale, and reset cleanly', () => {
        const { store, getOverride, patchOverride } = createOverrideStore();
        initThemeAppearance({ getOverride, patchOverride });

        document.documentElement.style.setProperty('--mainFontSize', '16px');
        syncThemeAppearance('Azure');

        const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
        const sizeReadout = panel.querySelector('[data-typography-readout="font_size_offset"]');
        expect(sizeReadout.textContent).toBe('16px · Follow Theme');

        // Weight radiogroup keyboard navigation (Default -> Light -> End -> Home)
        const weightButtons = Array.from(panel.querySelectorAll('.theme-weight-item'));
        expect(weightButtons).toHaveLength(4);
        expect(weightButtons[0].dataset.weight).toBe('default');
        expect(weightButtons[0].getAttribute('aria-checked')).toBe('true');

        weightButtons[0].focus();
        weightButtons[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        expect(document.activeElement).toBe(weightButtons[1]);
        expect(document.documentElement.getAttribute('data-reading-weight')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-reading-weight')).toBe('300');

        weightButtons[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        expect(document.activeElement).toBe(weightButtons[0]);
        expect(document.documentElement.hasAttribute('data-reading-weight')).toBe(false);
        expect(store.Azure).toBeUndefined();

        // Size offset slider live input (no persist) then change (persist)
        patchOverride.mockClear();
        const sizeSlider = /** @type {HTMLInputElement} */ (panel.querySelector('input[data-typography-key="font_size_offset"]'));
        sizeSlider.value = '2';
        sizeSlider.dispatchEvent(new Event('input', { bubbles: true }));
        expect(document.documentElement.getAttribute('data-reading-size')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-reading-size')).toBe('clamp(11px, calc(var(--mainFontSize) + 2px), 28px)');
        expect(sizeReadout.textContent).toBe('18px (+2)');
        expect(patchOverride).not.toHaveBeenCalled();

        sizeSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(store.Azure).toEqual({ typography: { font_size_offset: 2 } });

        // External --fontScale fallback when --mainFontSize is not a direct px literal
        document.documentElement.style.removeProperty('--mainFontSize');
        document.documentElement.style.setProperty('--fontScale', '1.2');
        refreshTypographySizeReadout();
        expect(sizeReadout.textContent).toBe('20px (+2)');

        // Line height & paragraph spacing sliders + single-field clear button
        const lineSlider = /** @type {HTMLInputElement} */ (panel.querySelector('input[data-typography-key="line_height"]'));
        lineSlider.value = '1.9';
        lineSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(document.documentElement.getAttribute('data-reading-line-height')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-reading-line-height')).toBe('1.9');

        const paraSlider = /** @type {HTMLInputElement} */ (panel.querySelector('input[data-typography-key="para_spacing"]'));
        paraSlider.value = '1.2';
        paraSlider.dispatchEvent(new Event('change', { bubbles: true }));
        expect(document.documentElement.getAttribute('data-reading-para-spacing')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-reading-para-spacing')).toBe('1.2em');

        const lineClearBtn = /** @type {HTMLButtonElement} */ (panel.querySelector('button[data-typography-clear="line_height"]'));
        expect(lineClearBtn.hidden).toBe(false);
        lineClearBtn.click();
        expect(document.documentElement.hasAttribute('data-reading-line-height')).toBe(false);
        expect(store.Azure.typography).toEqual({ font_size_offset: 2, para_spacing: 1.2 });

        // One-click reset clears everything sparsely
        expect(resetThemeAppearance()).toBe(true);
        expect(document.documentElement.hasAttribute('data-reading-size')).toBe(false);
        expect(document.documentElement.hasAttribute('data-reading-para-spacing')).toBe(false);
        expect(store.Azure).toBeUndefined();
        expect(hasActiveAppearanceOverride('Azure')).toBe(false);
    });

    test('supports per-role reading overrides (all, assistant, user) with explicit 0 size offset and UI font opt-out', () => {
        expect(READING_ROLES).toEqual(['all', 'assistant', 'user']);

        // Normalizer preserves explicit 0 size offset and ui opt-out for role overrides only
        expect(normalizeFontOverride({ preset: 'ui' }, 'inherit')).toEqual({ preset: 'inherit', custom_family: '' });
        expect(normalizeFontOverride({ preset: 'ui' }, 'inherit', { allowUiOptOut: true })).toEqual({ preset: 'ui', custom_family: '' });
        expect(normalizeTypographyOverride({ font_size_offset: 0 }, { allowZeroSizeOffset: true })).toEqual({
            font_size_offset: 0,
            font_weight: null,
            line_height: null,
            para_spacing: null,
        });
        expect(normalizeReadingRoleOverride({
            reading_font: { preset: 'ui' },
            typography: { font_size_offset: 0, font_weight: 400 },
        })).toEqual({
            reading_font: { preset: 'ui', custom_family: '' },
            typography: {
                font_size_offset: 0,
                font_weight: 400,
                line_height: null,
                para_spacing: null,
            },
        });

        const { store, getOverride, patchOverride } = createOverrideStore();
        initThemeAppearance({ getOverride, patchOverride });
        document.documentElement.style.setProperty('--mainFontSize', '15px');
        syncThemeAppearance('Lens');

        const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
        const tabs = Array.from(panel.querySelectorAll('.theme-role-tab'));
        expect(tabs.map((t) => t.dataset.readingRole)).toEqual(['all', 'assistant', 'user']);
        expect(tabs[0].getAttribute('aria-selected')).toBe('true');

        // Keyboard navigation: ArrowRight from All -> Assistant
        tabs[0].focus();
        tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        expect(document.activeElement).toBe(tabs[1]);
        expect(tabs[1].getAttribute('aria-selected')).toBe('true');

        const readingSelect = /** @type {HTMLSelectElement} */ (document.getElementById('theme_reading_font_preset'));
        const sizeSlider = /** @type {HTMLInputElement} */ (panel.querySelector('input[data-typography-key="font_size_offset"]'));
        const sizeReadout = panel.querySelector('[data-typography-readout="font_size_offset"]');
        const lineSlider = /** @type {HTMLInputElement} */ (panel.querySelector('input[data-typography-key="line_height"]'));
        const paraSlider = /** @type {HTMLInputElement} */ (panel.querySelector('input[data-typography-key="para_spacing"]'));
        const roleResetBtn = /** @type {HTMLButtonElement} */ (document.getElementById(THEME_READING_ROLE_RESET_BTN_ID));

        expect(roleResetBtn.disabled).toBe(true);

        // Configure assistant-only reading font, size (+3), weight (400), line height (2.1), para spacing (1.1)
        readingSelect.value = 'sys-kaiti';
        readingSelect.dispatchEvent(new Event('change'));
        sizeSlider.value = '3';
        sizeSlider.dispatchEvent(new Event('change', { bubbles: true }));
        panel.querySelector('.theme-weight-item[data-weight="400"]').click();
        lineSlider.value = '2.1';
        lineSlider.dispatchEvent(new Event('change', { bubbles: true }));
        paraSlider.value = '1.1';
        paraSlider.dispatchEvent(new Event('change', { bubbles: true }));

        // Assistant attributes set; All and User remain zero-injection
        expect(document.documentElement.getAttribute('data-assistant-reading-font')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-font')).toContain('Kaiti');
        expect(document.documentElement.getAttribute('data-assistant-reading-size')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-size')).toBe('clamp(11px, calc(var(--mainFontSize) + 3px), 28px)');
        expect(document.documentElement.getAttribute('data-assistant-reading-weight')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-weight')).toBe('400');
        expect(document.documentElement.getAttribute('data-assistant-reading-line-height')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-line-height')).toBe('2.1');
        expect(document.documentElement.getAttribute('data-assistant-reading-para-spacing')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-para-spacing')).toBe('1.1em');

        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);
        expect(document.documentElement.hasAttribute('data-reading-size')).toBe(false);
        expect(document.documentElement.hasAttribute('data-user-reading-font')).toBe(false);
        expect(document.documentElement.hasAttribute('data-user-reading-size')).toBe(false);

        // Only assistant tab dot is visible; badge & role reset enabled
        expect(tabs[0].querySelector('.theme-role-tab-dot').hidden).toBe(true);
        expect(tabs[1].querySelector('.theme-role-tab-dot').hidden).toBe(false);
        expect(tabs[2].querySelector('.theme-role-tab-dot').hidden).toBe(true);
        expect(roleResetBtn.disabled).toBe(false);
        expect(hasActiveAppearanceOverride('Lens')).toBe(true);
        expect(store.Lens).toEqual({
            reading_roles: {
                assistant: {
                    reading_font: { preset: 'sys-kaiti' },
                    typography: {
                        font_size_offset: 3,
                        font_weight: 400,
                        line_height: 2.1,
                        para_spacing: 1.1,
                    },
                },
            },
        });

        // Set All font + size (+2), then switch to User and pin User back to UI font & +0px
        tabs[0].click();
        readingSelect.value = 'sys-serif';
        readingSelect.dispatchEvent(new Event('change'));
        sizeSlider.value = '2';
        sizeSlider.dispatchEvent(new Event('change', { bubbles: true }));

        tabs[2].click();
        expect(sizeReadout.textContent).toBe('17px · Follow All');
        expect(readingSelect.querySelector('option[value="ui"]')).not.toBeNull();

        readingSelect.value = 'ui';
        readingSelect.dispatchEvent(new Event('change'));
        sizeSlider.value = '0';
        sizeSlider.dispatchEvent(new Event('change', { bubbles: true }));

        expect(document.documentElement.getAttribute('data-user-reading-font')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-user-reading-font')).toBe('var(--luker-ui-font, var(--mainFontFamily))');
        expect(document.documentElement.getAttribute('data-user-reading-size')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-user-reading-size')).toBe('clamp(11px, var(--mainFontSize), 28px)');
        expect(sizeReadout.textContent).toBe('15px (+0)');
        expect(store.Lens.reading_roles.user).toEqual({
            reading_font: { preset: 'ui' },
            typography: { font_size_offset: 0 },
        });

        // Clearing User size via clear button reverts to Follow All
        const sizeClearBtn = /** @type {HTMLButtonElement} */ (panel.querySelector('button[data-typography-clear="font_size_offset"]'));
        expect(sizeClearBtn.hidden).toBe(false);
        sizeClearBtn.click();
        expect(document.documentElement.hasAttribute('data-user-reading-size')).toBe(false);
        expect(sizeReadout.textContent).toBe('17px · Follow All');

        // Per-role reset clears only the active role (user), keeping all and assistant intact
        expect(resetReadingRoleAppearance('user')).toBe(true);
        expect(document.documentElement.hasAttribute('data-user-reading-font')).toBe(false);
        expect(document.documentElement.getAttribute('data-assistant-reading-font')).toBe('custom');
        expect(document.documentElement.getAttribute('data-reading-font')).toBe('custom');
        expect(store.Lens.reading_roles.user).toBeUndefined();
        expect(store.Lens.reading_roles.assistant).toBeDefined();

        // Theme switch clears all role attributes & vars with zero residue, and restores cleanly on switch back
        syncThemeAppearance('Azure');
        expect(document.documentElement.hasAttribute('data-assistant-reading-font')).toBe(false);
        expect(document.documentElement.hasAttribute('data-assistant-reading-size')).toBe(false);
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-font')).toBe('');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-size')).toBe('');

        syncThemeAppearance('Lens');
        expect(document.documentElement.getAttribute('data-assistant-reading-font')).toBe('custom');
        expect(document.documentElement.getAttribute('data-assistant-reading-size')).toBe('custom');

        // Full reset clears All and every role sparsely
        expect(resetThemeAppearance()).toBe(true);
        expect(document.documentElement.hasAttribute('data-assistant-reading-font')).toBe(false);
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);
        expect(store.Lens).toBeUndefined();
        expect(hasActiveAppearanceOverride('Lens')).toBe(false);
    });

    test('theme-overrides.css scopes chat rules under #chat without !important and style.css scales base line-height with em', () => {
        const overridesCss = fs.readFileSync(path.join(REPO_ROOT, 'public/css/theme-overrides.css'), 'utf8');
        const overridesNoComments = overridesCss.replace(/\/\*[\s\S]*?\*\//g, '');
        const styleCss = fs.readFileSync(path.join(REPO_ROOT, 'public/style.css'), 'utf8');

        expect(overridesNoComments).not.toMatch(/!important/i);
        expect(overridesCss).toContain('html[data-reading-font="custom"] #chat .mes .mes_text');
        expect(overridesCss).toContain('html[data-assistant-reading-font="custom"] #chat .mes[is_user="false"]:not(.smallSysMes) .mes_text');
        expect(overridesCss).toContain('html[data-user-reading-font="custom"] #chat .mes[is_user="true"] .mes_text');
        expect(overridesCss).toContain('html[data-assistant-reading-size="custom"] #chat .mes[is_user="false"]:not(.smallSysMes) .mes_text');
        expect(overridesCss).toContain('html[data-user-reading-size="custom"] #chat .mes[is_user="true"] .mes_text');

        // Non-Lens base line-height scales relative to .mes_text font-size (1em) rather than fixed --mainFontSize
        expect(styleCss).toMatch(/\.mes_text,\s*\.mes_reasoning\s*\{[^}]*line-height:\s*calc\(1em \+ 0\.5rem\);/);
    });

    test('retains persisted user-font:<id> overrides across async load, populates Custom Fonts optgroup, surfaces broken/missing fonts, and opens Manage Fonts', async () => {
        const { store, getOverride, patchOverride } = createOverrideStore({
            Lens: {
                reading_roles: {
                    assistant: {
                        reading_font: { preset: 'user-font:f_111111111111' },
                    },
                },
            },
        });
        const openFontManager = jest.fn();
        initThemeAppearance({ getOverride, patchOverride, openFontManager });

        // Boot before loadUserFonts resolves: override stays retained without injecting broken CSS
        syncThemeAppearance('Lens');
        expect(store.Lens.reading_roles.assistant.reading_font).toEqual({ preset: 'user-font:f_111111111111' });
        expect(document.documentElement.hasAttribute('data-assistant-reading-font')).toBe(false);

        const manageBtn = document.getElementById(THEME_MANAGE_FONTS_BTN_ID);
        expect(manageBtn).not.toBeNull();
        manageBtn.click();
        expect(openFontManager).toHaveBeenCalledTimes(1);

        // Once custom fonts finish loading, assistant CSS var applies immediately and optgroup populates
        initFontLibrary({
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    fonts: [
                        {
                            valid: true,
                            id: 'f_111111111111',
                            name: 'LXGW WenKai',
                            family: 'LukerFont_f_111111111111',
                            source: 'local',
                            url: '/user/fonts/f_111111111111.woff2',
                            cssFormat: 'woff2',
                        },
                        {
                            valid: false,
                            id: 'f_222222222222',
                            name: 'Corrupt Font',
                            source: 'local',
                            error: 'Missing font binary file: f_222222222222.woff2',
                        },
                    ],
                }),
            }),
        });
        await loadUserFonts({ force: true });

        expect(document.documentElement.getAttribute('data-assistant-reading-font')).toBe('custom');
        expect(document.documentElement.style.getPropertyValue('--luker-assistant-reading-font')).toContain('"LukerFont_f_111111111111"');

        const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
        const uiSelect = /** @type {HTMLSelectElement} */ (document.getElementById('theme_ui_font_preset'));
        const userOptgroup = uiSelect.querySelector('optgroup[data-font-group="user-fonts"]');
        expect(userOptgroup).not.toBeNull();
        expect(Array.from(userOptgroup.querySelectorAll('option')).map(o => o.value)).toEqual(['user-font:f_111111111111']);

        // Selecting a corrupt entry in persisted settings shows actionable warning and injects zero CSS
        store.Azure = {
            reading_font: { preset: 'user-font:f_222222222222' },
        };
        syncThemeAppearance('Azure');
        expect(document.documentElement.hasAttribute('data-reading-font')).toBe(false);
        const statusEl = panel.querySelector('#theme_reading_font_status');
        expect(statusEl.hidden).toBe(false);
        expect(statusEl.dataset.status).toBe('warn');
        expect(statusEl.textContent).toContain('f_222222222222.woff2');
    });

    test('renders live dual-message reading preview synced with role tabs and mirrored in theme-overrides.css', () => {
        const { getOverride, patchOverride } = createOverrideStore();
        initThemeAppearance({ getOverride, patchOverride });
        syncThemeAppearance('Lens');

        const panel = document.getElementById(THEME_APPEARANCE_PANEL_ID);
        const preview = document.getElementById(THEME_READING_PREVIEW_ID);
        expect(preview).not.toBeNull();
        expect(preview.dataset.activeRole).toBe('all');

        const userMsg = preview.querySelector('.theme-preview-msg[data-preview-role="user"]');
        const assistantMsg = preview.querySelector('.theme-preview-msg[data-preview-role="assistant"]');
        expect(userMsg).not.toBeNull();
        expect(assistantMsg).not.toBeNull();
        expect(assistantMsg.querySelectorAll('.theme-preview-text > p')).toHaveLength(2);
        expect(assistantMsg.querySelector('.theme-preview-text em')).not.toBeNull();
        expect(assistantMsg.querySelector('.theme-preview-text q')).not.toBeNull();

        // Clicking assistant preview card switches active tab and updates data-active-role
        assistantMsg.click();
        expect(preview.dataset.activeRole).toBe('assistant');
        expect(panel.querySelector('.theme-role-tab[data-reading-role="assistant"]').getAttribute('aria-selected')).toBe('true');

        // Keyboard Enter on user preview card switches active tab to user
        userMsg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(preview.dataset.activeRole).toBe('user');
        expect(panel.querySelector('.theme-role-tab[data-reading-role="user"]').getAttribute('aria-selected')).toBe('true');

        // Switching back to All tab syncs preview data-active-role
        panel.querySelector('.theme-role-tab[data-reading-role="all"]').click();
        expect(preview.dataset.activeRole).toBe('all');

        // Verify CSS cascade mirrors all/assistant/user variables onto #theme-reading-preview without !important
        const overridesCss = fs.readFileSync(path.join(REPO_ROOT, 'public/css/theme-overrides.css'), 'utf8');
        const overridesNoComments = overridesCss.replace(/\/\*[\s\S]*?\*\//g, '');
        expect(overridesNoComments).not.toMatch(/!important/i);
        expect(overridesNoComments).toContain('#theme-reading-preview .theme-preview-msg .theme-preview-text');
        expect(overridesNoComments).toContain('#theme-reading-preview .theme-preview-msg[data-preview-role="assistant"] .theme-preview-text');
        expect(overridesNoComments).toContain('#theme-reading-preview .theme-preview-msg[data-preview-role="user"] .theme-preview-text');
    });
});
