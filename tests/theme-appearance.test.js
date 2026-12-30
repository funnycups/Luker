import { describe, expect, test } from '@jest/globals';

import {
    FONT_PRESETS,
    READING_ROLES,
    normalizeFontOverride,
    normalizeReadingRoleOverride,
    normalizeTypographyOverride,
    sanitizeCustomFontName,
} from '../public/scripts/theme-appearance.js';

describe('Per-theme UI font, reading font, and reading typography overrides', () => {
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
            expect(preset.stack ?? '').not.toMatch(/@import|url\s*\(/i);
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

    test('READING_ROLES and normalizeReadingRoleOverride preserve explicit 0 size offset and UI font opt-out for role overrides', () => {
        expect(READING_ROLES).toEqual(['all', 'assistant', 'user']);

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
    });
});
