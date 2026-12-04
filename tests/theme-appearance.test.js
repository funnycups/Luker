/** @jest-environment jsdom */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import {
    FONT_PRESETS,
    MINIMAL_MODE_STORAGE_KEY,
    WEB_FONT_LINK_ID,
    __resetThemeAppearanceForTests,
    detectLocalFontAvailable,
    hasActiveAppearanceOverride,
    initThemeAppearance,
    isMinimalModeActive,
    sanitizeCustomFontName,
    syncThemeAppearance,
} from '../public/scripts/theme-appearance.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APPEARANCE_JS = fs.readFileSync(path.join(REPO_ROOT, 'public/scripts/theme-appearance.js'), 'utf8');
const MINIMAL_CSS = fs.readFileSync(path.join(REPO_ROOT, 'public/css/minimal-mode.css'), 'utf8');
const LENS_CSS = fs.readFileSync(path.join(REPO_ROOT, 'public/css/themes/lens.css'), 'utf8');
const STYLE_CSS = fs.readFileSync(path.join(REPO_ROOT, 'public/style.css'), 'utf8');

function stripCssComments(css) {
    return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function mountAppearanceSlots() {
    document.body.innerHTML = `
        <div id="theme-appearance-drawer">
            <section id="theme-font-section" data-appearance-slot="font" hidden></section>
            <section id="theme-typography-section" data-appearance-slot="typography" hidden></section>
            <section id="theme-performance-section" data-appearance-slot="performance" hidden></section>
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
            if (next[k] === undefined) delete next[k];
        }
        if (Object.keys(next).length === 0) {
            delete store[key];
        } else {
            store[key] = next;
        }
    });
    return { store, getOverride, patchOverride };
}

function mockCanvasProbe(measureFn) {
    const measureText = jest.fn(function (text) {
        return { width: measureFn(this.font, text) };
    });
    const spy = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((type) => {
        if (type !== '2d') return null;
        return {
            font: '',
            measureText,
        };
    });
    return { spy, measureText };
}

describe('Theme appearance: tiered font selection, on-demand web fonts & minimal mode', () => {
    beforeEach(() => {
        __resetThemeAppearanceForTests();
        localStorage.clear();
        document.head.innerHTML = '';
        mountAppearanceSlots();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        __resetThemeAppearanceForTests();
        localStorage.clear();
        document.head.innerHTML = '';
    });

    test('FONT_PRESETS exposes expanded 4-tier catalog with zero PingFang presets and zero @import/url()', () => {
        const ids = FONT_PRESETS.map((p) => p.id);
        expect(ids).toEqual([
            'theme',
            'sys-sans',
            'sys-serif',
            'sys-kaiti',
            'sys-fangsong',
            'sys-yuanti',
            'sys-mono',
            'local-source-han-sans',
            'local-source-han-serif',
            'local-lxgw-wenkai',
            'local-harmony-sans',
            'local-misans',
            'local-yahei',
            'local-inter',
            'local-georgia',
            'builtin-noto-sans',
            'builtin-noto-mono',
            'web-lxgw-wenkai',
            'web-noto-serif-sc',
            'web-noto-sans-sc',
            'web-kinghwa-oldsong',
            'web-jf-openhuninn',
            'custom-local',
        ]);

        const stacks = FONT_PRESETS.map((p) => p.stack).filter(Boolean);
        expect(stacks.length).toBeGreaterThan(0);
        for (const stack of stacks) {
            expect(stack).not.toMatch(/@import|url\s*\(/i);
        }

        const webPresets = FONT_PRESETS.filter((p) => p.group === 'web');
        expect(webPresets).toHaveLength(5);
        for (const preset of webPresets) {
            expect(preset.stylesheetUrl).toMatch(/^https:\/\/fontsapi\.zeoseven\.com\/\d+\/main\/result\.css$/);
        }

        expect(APPEARANCE_JS).not.toMatch(/pingfang|苹方/i);
        expect(LENS_CSS).not.toContain('PingFangSC-Web');
        expect(MINIMAL_MODE_STORAGE_KEY).toBe('luker_ui_minimal_last');
        expect(WEB_FONT_LINK_ID).toBe('luker-web-font-link');
    });

    test('sanitizeCustomFontName allows valid English/CJK names and rejects CSS injection', () => {
        expect(sanitizeCustomFontName('LXGW WenKai')).toBe('LXGW WenKai');
        expect(sanitizeCustomFontName('  "Source Han   Serif SC"  ')).toBe('Source Han Serif SC');
        expect(sanitizeCustomFontName('\'霞鹜文楷\'')).toBe('霞鹜文楷');
        expect(sanitizeCustomFontName('HarmonyOS_Sans-SC.1')).toBe('HarmonyOS_Sans-SC.1');

        expect(sanitizeCustomFontName('')).toBe('');
        expect(sanitizeCustomFontName('   ')).toBe('');
        expect(sanitizeCustomFontName(null)).toBe('');
        expect(sanitizeCustomFontName('a'.repeat(81))).toBe('');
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

    test('detectLocalFontAvailable supports dual Latin/CJK probing, caching, and null fallback without Canvas', () => {
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = () => null;
        try {
            expect(detectLocalFontAvailable('LXGW WenKai')).toBeNull();
        } finally {
            HTMLCanvasElement.prototype.getContext = origGetContext;
        }

        expect(detectLocalFontAvailable('bad;font')).toBe(false);

        const { measureText } = mockCanvasProbe((font, text) => {
            const isCjkSample = /永/.test(text);
            if (isCjkSample && font.includes('"霞鹜文楷"')) return 340;
            if (font.includes('"MissingFont"')) return isCjkSample ? 320 : 280;
            if (!isCjkSample && font.includes('"InterLocal"')) return 295;
            return isCjkSample ? 320 : 280;
        });

        expect(detectLocalFontAvailable('霞鹜文楷')).toBe(true);
        expect(detectLocalFontAvailable('InterLocal')).toBe(true);
        expect(detectLocalFontAvailable('MissingFont')).toBe(false);

        const callsBefore = measureText.mock.calls.length;
        expect(detectLocalFontAvailable('interlocal')).toBe(true);
        expect(detectLocalFontAvailable('MissingFont')).toBe(false);
        expect(measureText.mock.calls.length).toBe(callsBefore);
    });

    test('renders local, built-in, and custom font hints accurately with zero web font link until selected', () => {
        const { store, getOverride, patchOverride } = createOverrideStore();
        const syncDrawerVisibility = jest.fn();
        const onBadgeChange = jest.fn();
        const onMinimalModeChange = jest.fn();

        mockCanvasProbe((font, text) => {
            const isCjk = /永/.test(text);
            if (isCjk && (font.includes('"霞鹜文楷"') || font.includes('"LXGW WenKai"'))) return 350;
            return isCjk ? 320 : 280;
        });

        initThemeAppearance({
            getOverride,
            patchOverride,
            onMinimalModeChange,
            onBadgeChange,
            syncDrawerVisibility,
        });

        syncThemeAppearance('Lens');

        const fontSection = document.getElementById('theme-font-section');
        const perfSection = document.getElementById('theme-performance-section');
        const select = document.getElementById('ui_font_preset');
        const customInput = document.getElementById('ui_custom_font');
        const meta = document.getElementById('ui_font_meta');

        expect(fontSection.hidden).toBe(false);
        expect(perfSection.hidden).toBe(false);
        expect(customInput.hidden).toBe(true);
        expect(customInput.placeholder).toBe('e.g. LXGW WenKai, MiSans, Source Han Serif SC');
        expect(document.getElementById(WEB_FONT_LINK_ID)).toBeNull();
        expect(syncDrawerVisibility).toHaveBeenCalled();
        expect(meta.dataset.status).toBe('zero');
        expect(meta.textContent).toContain('0 KB');

        // Installed Tier 0 local popular font -> detected + zero status
        select.value = 'local-lxgw-wenkai';
        select.dispatchEvent(new Event('change'));
        expect(meta.dataset.status).toBe('zero');
        expect(meta.textContent).toContain('Detected on this device');
        expect(document.getElementById(WEB_FONT_LINK_ID)).toBeNull();

        // Uninstalled Tier 0 local font -> warn + auto-fallback message
        select.value = 'local-harmony-sans';
        select.dispatchEvent(new Event('change'));
        expect(meta.dataset.status).toBe('warn');
        expect(meta.textContent).toContain('Not installed on this device');
        expect(meta.textContent).toContain('0 KB');

        // Built-in Noto Sans reveals real ~501-687 KB budget & Latin-only note
        select.value = 'builtin-noto-sans';
        select.dispatchEvent(new Event('change'));
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toContain('"Noto Sans"');
        expect(store.Lens.font).toEqual({ preset: 'builtin-noto-sans' });
        expect(meta.dataset.status).toBe('bundled');
        expect(meta.textContent).toContain('501–687 KB');
        expect(meta.textContent).toContain('Latin');

        // Built-in Noto Sans Mono reveals real ~133-268 KB budget
        select.value = 'builtin-noto-mono';
        select.dispatchEvent(new Event('change'));
        expect(meta.dataset.status).toBe('bundled');
        expect(meta.textContent).toContain('133–268 KB');

        // Custom local font: rejects unsafe CSS, accepts valid local CJK font
        select.value = 'custom-local';
        select.dispatchEvent(new Event('change'));
        expect(customInput.hidden).toBe(false);
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toBe('');

        customInput.value = 'url(https://evil.example/x.woff2)';
        customInput.dispatchEvent(new Event('change'));
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toBe('');
        expect(meta.dataset.status).toBe('warn');
        expect(store.Lens?.font).toBeUndefined();

        customInput.value = '"霞鹜文楷"';
        customInput.dispatchEvent(new Event('change'));
        expect(customInput.value).toBe('霞鹜文楷');
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toContain('"霞鹜文楷"');
        expect(store.Lens.font).toEqual({ preset: 'custom-local', custom_family: '霞鹜文楷' });
        expect(meta.dataset.status).toBe('zero');
        expect(meta.textContent).toContain('霞鹜文楷');

        // Returning to Follow Theme clears CSS var and sparsely deletes override
        select.value = 'theme';
        select.dispatchEvent(new Event('change'));
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toBe('');
        expect(store.Lens).toBeUndefined();
    });

    test('Tier 2 on-demand split web fonts mount <link> only when selected, handle load/error, and unmount cleanly on switch', () => {
        const { store, getOverride, patchOverride } = createOverrideStore();
        const onBadgeChange = jest.fn();
        const syncDrawerVisibility = jest.fn();

        initThemeAppearance({
            getOverride,
            patchOverride,
            onBadgeChange,
            syncDrawerVisibility,
        });

        syncThemeAppearance('Lens');
        expect(document.getElementById(WEB_FONT_LINK_ID)).toBeNull();

        const select = document.getElementById('ui_font_preset');
        const meta = document.getElementById('ui_font_meta');

        // Select web-lxgw-wenkai -> mounts <link> on demand and shows loading hint
        select.value = 'web-lxgw-wenkai';
        select.dispatchEvent(new Event('change'));

        const link1 = document.getElementById(WEB_FONT_LINK_ID);
        expect(link1).not.toBeNull();
        expect(link1.tagName).toBe('LINK');
        expect(link1.getAttribute('rel')).toBe('stylesheet');
        expect(link1.getAttribute('href')).toBe('https://fontsapi.zeoseven.com/292/main/result.css');
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toContain('"LXGW WenKai"');
        expect(store.Lens.font).toEqual({ preset: 'web-lxgw-wenkai' });
        expect(meta.dataset.status).toBe('bundled');
        expect(meta.textContent).toContain('Loading split font chunks');

        // Link finishes loading -> updates to steady resource/RAM hint
        link1.dispatchEvent(new Event('load'));
        expect(meta.dataset.status).toBe('bundled');
        expect(meta.textContent).toContain('~0.6–1.5 MB');
        expect(meta.textContent).toContain('+10–25 MB');

        // Switch to another web font -> replaces link href; error event shows friendly fallback
        select.value = 'web-noto-serif-sc';
        select.dispatchEvent(new Event('change'));
        const link2 = document.getElementById(WEB_FONT_LINK_ID);
        expect(link2).not.toBe(link1);
        expect(link2.getAttribute('href')).toBe('https://fontsapi.zeoseven.com/285/main/result.css');
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toContain('"Noto Serif CJK"');

        // Stale event on old link1 must be ignored
        link1.dispatchEvent(new Event('error'));
        expect(meta.dataset.status).toBe('bundled');

        // Real error on active link2 switches status to warn with fallback guidance
        link2.dispatchEvent(new Event('error'));
        expect(meta.dataset.status).toBe('warn');
        expect(meta.textContent).toContain('Web font failed to load');

        // Switching to a different theme without web font immediately removes #luker-web-font-link
        syncThemeAppearance('Azure');
        expect(document.getElementById(WEB_FONT_LINK_ID)).toBeNull();
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toBe('');

        // Switching back to Lens restores web font link, and choosing local font unmounts it
        syncThemeAppearance('Lens');
        expect(document.getElementById(WEB_FONT_LINK_ID)?.getAttribute('href')).toBe('https://fontsapi.zeoseven.com/285/main/result.css');

        select.value = 'sys-sans';
        select.dispatchEvent(new Event('change'));
        expect(document.getElementById(WEB_FONT_LINK_ID)).toBeNull();
        expect(meta.dataset.status).toBe('zero');
    });

    test('switching themes leaves zero residue and keeps minimal localStorage mirror reconciled', () => {
        const { store, getOverride, patchOverride } = createOverrideStore({
            Lens: {
                font: { preset: 'sys-serif' },
                minimal_mode: true,
            },
        });
        const onMinimalModeChange = jest.fn();
        const onBadgeChange = jest.fn();
        const syncDrawerVisibility = jest.fn();

        initThemeAppearance({
            getOverride,
            patchOverride,
            onMinimalModeChange,
            onBadgeChange,
            syncDrawerVisibility,
        });

        syncThemeAppearance('Lens');
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toContain('"Songti SC"');
        expect(document.documentElement.getAttribute('data-ui-minimal')).toBe('true');
        expect(localStorage.getItem(MINIMAL_MODE_STORAGE_KEY)).toBe('1');
        expect(isMinimalModeActive()).toBe(true);
        expect(hasActiveAppearanceOverride('Lens')).toBe(true);
        expect(hasActiveAppearanceOverride('Azure')).toBe(false);
        expect(document.getElementById('ui_minimal_mode').checked).toBe(true);
        expect(onMinimalModeChange).toHaveBeenLastCalledWith(true);

        syncThemeAppearance('Azure');
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toBe('');
        expect(document.documentElement.hasAttribute('data-ui-minimal')).toBe(false);
        expect(localStorage.getItem(MINIMAL_MODE_STORAGE_KEY)).toBeNull();
        expect(isMinimalModeActive()).toBe(false);
        expect(document.getElementById('ui_minimal_mode').checked).toBe(false);
        expect(document.getElementById('ui_font_preset').value).toBe('theme');
        expect(onMinimalModeChange).toHaveBeenLastCalledWith(false);

        const checkbox = document.getElementById('ui_minimal_mode');
        patchOverride.mockClear();
        checkbox.checked = true;
        checkbox.dispatchEvent(new Event('change'));
        expect(patchOverride).toHaveBeenCalledTimes(1);
        expect(store.Azure).toEqual({ minimal_mode: true });
        expect(document.documentElement.getAttribute('data-ui-minimal')).toBe('true');
        expect(localStorage.getItem(MINIMAL_MODE_STORAGE_KEY)).toBe('1');

        checkbox.checked = false;
        checkbox.dispatchEvent(new Event('change'));
        expect(store.Azure).toBeUndefined();
        expect(document.documentElement.hasAttribute('data-ui-minimal')).toBe(false);
        expect(localStorage.getItem(MINIMAL_MODE_STORAGE_KEY)).toBeNull();

        syncThemeAppearance('Lens');
        expect(document.documentElement.getAttribute('data-ui-minimal')).toBe('true');
        expect(document.documentElement.style.getPropertyValue('--luker-user-font')).toContain('"Songti SC"');
        expect(localStorage.getItem(MINIMAL_MODE_STORAGE_KEY)).toBe('1');
    });

    test('minimal-mode.css, lens.css, and style.css satisfy all static performance, layout & compatibility red lines', () => {
        for (const css of [MINIMAL_CSS, LENS_CSS, STYLE_CSS]) {
            const opens = (css.match(/\{/g) || []).length;
            const closes = (css.match(/\}/g) || []).length;
            expect(opens).toBeGreaterThan(0);
            expect(opens).toBe(closes);
        }

        const minimalCode = stripCssComments(MINIMAL_CSS);

        // Hard red lines on minimal-mode.css
        expect(minimalCode).not.toMatch(/@import/i);
        expect(minimalCode).not.toMatch(/:has\s*\(/i);
        expect(minimalCode).not.toMatch(/scrollbar-color|scrollbar-width/i);
        expect(minimalCode).not.toContain('*');

        // Master specificity (0,2,1) > :root[data-theme-palette="mist"] (0,2,0)
        expect(minimalCode).toMatch(/html:root\[data-ui-minimal="true"\]/);

        // Disables both legacy body::before and Lens #bg1::after ambient glow
        expect(minimalCode).toMatch(/html\[data-ui-minimal="true"\]\s+body::before,\s*html\[data-ui-minimal="true"\]\s+#bg1::after/);

        // Compound box-shadow tokens must use valid 0 0 0 0 transparent (never 'none')
        expect(minimalCode).toMatch(/--lt-shadow:\s*0 0 0 0 transparent !important/);
        expect(minimalCode).toMatch(/--lt-shadow-lg:\s*0 0 0 0 transparent !important/);
        expect(minimalCode).toMatch(/--lt-composer-shadow:\s*0 0 0 0 transparent !important/);

        // Must NOT hide dialog.popup::before (prevents transparent modal dialog regression)
        expect(minimalCode).not.toMatch(/dialog\.popup[^}]*::before\s*\{[^}]*display\s*:\s*none/i);

        // Protects mix-blend-mode: difference in non-bubble mode & transparent non-Lens themes (Azure)
        expect(minimalCode).toMatch(/body:not\(\.bubblechat\)\s+#chat\s+\.mes\s*\{\s*contain:\s*none;/);
        expect(minimalCode).toContain('rgb(from var(--SmartThemeBlurTintColor) r g b / 1)');
        expect(minimalCode).toMatch(/body:not\(\.waifuMode\)\s+#bg1/);

        // Real Luker toast selectors (luker-toast.css) for blur, shadow, spinner & progress animations
        expect(minimalCode).toContain('#toast-container .luker-toast,');
        expect(minimalCode).toContain('#toast-container .luker-toast-task-spinner');
        expect(minimalCode).toContain('#toast-container .toast-progress');

        // Never call removeAttribute('data-i18n') (triggers i18n.js MutationObserver null TypeError)
        expect(APPEARANCE_JS).not.toMatch(/removeAttribute\s*\(\s*['"`]data-i18n['"`]\s*\)/);

        // lens.css preserves all modern features AND merges 11-29 layout/glow refinements
        expect(LENS_CSS).toContain('--lt-font: var(--luker-user-font,');
        expect(LENS_CSS).toMatch(/\.mes_text p,\s*\.mes_reasoning p\s*\{[\s\S]*?--lt-para/);
        expect(LENS_CSS).toContain('--lt-drawer-mobile-bg');
        expect(LENS_CSS).toContain('--lt-shadow-mobile');
        expect(LENS_CSS).toContain('dialog.popup:not(.transparent_dialogue_popup):not(:has(#loader))::before');
        expect(LENS_CSS).toContain('#option_impersonate_settings');
        expect(LENS_CSS).toContain(':root[data-theme-palette="mist"]');
        expect(LENS_CSS).toContain('#toast-container > .toast');

        expect(LENS_CSS).toMatch(/^#bg1::after\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?inset:\s*0;[\s\S]*?width:\s*100%;[\s\S]*?height:\s*100%;/m);
        expect(LENS_CSS).not.toMatch(/^body::before\s*\{/m);
        expect(LENS_CSS).toContain('body:not(.movingUI):not(.waifuMode):not(.luker-immersive-mode) #sheld');
        expect(LENS_CSS).toContain('body.PWA:not(.movingUI):not(.waifuMode) #sheld');
        expect(LENS_CSS).toContain('padding-left: env(safe-area-inset-left, 0px) !important;');
        expect(LENS_CSS).toContain('clamp(6px, calc(env(safe-area-inset-bottom, 0px) * 0.26), 10px) !important');
        expect(LENS_CSS).toContain('border-radius: 36px !important;');
        expect(LENS_CSS).toContain('border-radius: 30px !important;');
        expect(LENS_CSS).toContain('border-radius: 32px !important;');
        expect(LENS_CSS).toContain('border-radius: 28px !important;');
        expect(LENS_CSS).toContain('border-radius: 18px 18px 0 0 !important;');
        expect(LENS_CSS).toContain('#catgod-oracle-qrbar');

        // style.css hooks intact
        expect(STYLE_CSS).toContain('--mainFontFamily: var(--luker-user-font, "Noto Sans", sans-serif);');
        expect(STYLE_CSS).toContain('var(--luker-reading-weight, 500)');
        expect(STYLE_CSS).toContain('var(--luker-reading-line-height,');
        expect(STYLE_CSS).toContain('var(--luker-reading-size, inherit)');
        expect(STYLE_CSS).toContain('var(--luker-reading-para-spacing, 10px)');
    });
});
