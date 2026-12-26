import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from '@jest/globals';

import {
    DEFAULT_DARK_CANVAS_RGB,
    WCAG_LUMINANCE_CROSSOVER,
    classifyThemeLuminance,
    computeRelativeLuminance,
    parseCssRgbColor,
} from '../../public/scripts/theme-luminance.js';
import {
    bindSiteFaviconThemeSync,
    syncSiteFavicon,
} from '../../public/scripts/favicon-theme.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('theme luminance classification', () => {
    test('parseCssRgbColor parses hex and rgb/rgba syntaxes cleanly', () => {
        expect(parseCssRgbColor('#FFF')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
        expect(parseCssRgbColor('#0008')).toEqual({ r: 0, g: 0, b: 0, a: 136 / 255 });
        expect(parseCssRgbColor('#15171A')).toEqual({ r: 21, g: 23, b: 26, a: 1 });
        expect(parseCssRgbColor('  #15171a80  ')).toEqual({ r: 21, g: 23, b: 26, a: 128 / 255 });
        expect(parseCssRgbColor('rgb(23, 23, 23)')).toEqual({ r: 23, g: 23, b: 23, a: 1 });
        expect(parseCssRgbColor('rgba(23, 30, 33, 0.61)')).toEqual({ r: 23, g: 30, b: 33, a: 0.61 });
        expect(parseCssRgbColor('rgb(255 255 255 / 0.5)')).toEqual({ r: 255, g: 255, b: 255, a: 0.5 });
        expect(parseCssRgbColor('RGB(255 255 255 / 50%)')).toEqual({ r: 255, g: 255, b: 255, a: 0.5 });
    });

    test('parseCssRgbColor returns null on empty, non-string, or unsupported CSS values', () => {
        for (const bad of ['', null, undefined, 'var(--lt-theme-color)', 'not-a-color', '#12', '#12345', 'rgb(999, 0, 0)', 'rgba(1, 2)']) {
            expect(parseCssRgbColor(bad)).toBeNull();
        }
    });

    test('computeRelativeLuminance matches WCAG 2.1 sRGB linearization', () => {
        expect(computeRelativeLuminance({ r: 0, g: 0, b: 0 })).toBe(0);
        expect(computeRelativeLuminance({ r: 255, g: 255, b: 255 })).toBe(1);
        expect(computeRelativeLuminance({ r: 255, g: 0, b: 0 })).toBeCloseTo(0.2126, 4);
        expect(WCAG_LUMINANCE_CROSSOVER).toBeCloseTo(Math.sqrt(1.05 * 0.05) - 0.05, 8);
        expect(DEFAULT_DARK_CANVAS_RGB).toEqual({ r: 36, g: 36, b: 37 });
    });

    test('classifies every built-in theme and Lens palette accurately', () => {
        const themesDir = path.join(REPO_ROOT, 'default', 'content', 'themes');
        const themeFiles = fs.readdirSync(themesDir).filter(f => f.endsWith('.json'));
        expect(themeFiles.length).toBeGreaterThanOrEqual(6);

        for (const file of themeFiles) {
            const theme = JSON.parse(fs.readFileSync(path.join(themesDir, file), 'utf8'));
            expect(classifyThemeLuminance(theme.blur_tint_color)).toBe('dark');
        }

        // Lens palettes: night & ink are dark, mist & paper are light
        const lens = JSON.parse(fs.readFileSync(path.join(themesDir, 'Lens.json'), 'utf8'));
        const byId = Object.fromEntries(lens.palettes.items.map(item => [item.id, item]));
        expect(classifyThemeLuminance(byId.night.theme_color)).toBe('dark');
        expect(classifyThemeLuminance(byId.ink.theme_color)).toBe('dark');
        expect(classifyThemeLuminance(byId.mist.theme_color)).toBe('light');
        expect(classifyThemeLuminance(byId.paper.theme_color)).toBe('light');
    });

    test('alpha-composites semi-transparent tints over the default dark canvas', () => {
        expect(classifyThemeLuminance('rgba(255, 255, 255, 0.08)')).toBe('dark');
        expect(classifyThemeLuminance('rgba(255, 255, 255, 0.85)')).toBe('light');
        expect(classifyThemeLuminance('rgba(0, 0, 0, 0)')).toBe('dark');
    });

    test('falls back safely to dark on missing or unparseable colors', () => {
        for (const input of [null, undefined, '', 'var(--lt-theme-color)', 'transparent']) {
            expect(classifyThemeLuminance(input)).toBe('dark');
        }
    });

    test('syncs site SVG and PNG favicons to OS prefers-color-scheme and detaches on dispose', () => {
        const makeLink = (href) => ({
            href,
            setAttribute(name, val) {
                if (name === 'href') this.href = val;
            },
        });
        const svgLink = makeLink('favicon.svg');
        const pngLink = makeLink('favicon.png');
        const fakeDoc = {
            querySelector(sel) {
                if (sel === 'link.js-site-favicon[type="image/svg+xml"]') return svgLink;
                if (sel === 'link.js-site-favicon[type="image/png"]') return pngLink;
                return null;
            },
        };

        const listeners = new Set();
        const fakeMediaQuery = {
            matches: true,
            addEventListener(type, fn) {
                if (type === 'change') listeners.add(fn);
            },
            removeEventListener(type, fn) {
                if (type === 'change') listeners.delete(fn);
            },
        };
        const fakeWin = {
            matchMedia(query) {
                expect(query).toBe('(prefers-color-scheme: dark)');
                return fakeMediaQuery;
            },
        };

        const dispose = bindSiteFaviconThemeSync({ doc: fakeDoc, win: fakeWin });
        expect(svgLink.href).toBe('favicon-dark.svg');
        expect(pngLink.href).toBe('favicon-dark.png');
        expect(listeners.size).toBe(1);

        // Live toggle to light chrome
        for (const fn of listeners) fn({ matches: false });
        expect(svgLink.href).toBe('favicon.svg');
        expect(pngLink.href).toBe('favicon.png');

        // Live toggle back to dark chrome
        for (const fn of listeners) fn({ matches: true });
        expect(svgLink.href).toBe('favicon-dark.svg');
        expect(pngLink.href).toBe('favicon-dark.png');

        // Direct call works and dispose is idempotent
        syncSiteFavicon(fakeDoc, false);
        expect(svgLink.href).toBe('favicon.svg');
        expect(pngLink.href).toBe('favicon.png');
        dispose();
        dispose();
        expect(listeners.size).toBe(0);
    });
});
