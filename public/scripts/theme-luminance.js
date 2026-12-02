/**
 * Default Luker page background (`rgb(36, 36, 37)` in `public/index.html`), used
 * as the compositing backdrop when a theme tint color carries alpha < 1.
 */
export const DEFAULT_DARK_CANVAS_RGB = Object.freeze({ r: 36, g: 36, b: 37 });

/**
 * Exact WCAG 2.1 equal-contrast crossover (`sqrt(1.05 * 0.05) - 0.05`):
 * surfaces with relative luminance above this threshold have higher contrast
 * against pure black (`#000000`) than pure white (`#FFFFFF`).
 */
export const WCAG_LUMINANCE_CROSSOVER = Math.sqrt(1.05 * 0.05) - 0.05;

function parseRgbChannel(token) {
    const trimmed = String(token || '').trim();
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value < 0 || value > 255) {
        return null;
    }
    return value;
}

function parseAlphaChannel(token) {
    const trimmed = String(token || '').trim();
    if (trimmed.endsWith('%')) {
        const pct = Number(trimmed.slice(0, -1));
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
            return null;
        }
        return pct / 100;
    }
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
        return null;
    }
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value < 0 || value > 1) {
        return null;
    }
    return value;
}

/**
 * Parses hex (`#RGB`, `#RGBA`, `#RRGGBB`, `#RRGGBBAA`) and CSS `rgb()`/`rgba()`
 * colors (both comma-separated and CSS Color 4 space/slash syntax).
 * @param {string|null|undefined} cssColor
 * @returns {{ r: number, g: number, b: number, a: number } | null}
 */
export function parseCssRgbColor(cssColor) {
    if (typeof cssColor !== 'string') {
        return null;
    }
    const trimmed = cssColor.trim();
    if (!trimmed) {
        return null;
    }

    if (trimmed.startsWith('#')) {
        const hex = trimmed.slice(1);
        if (!/^[0-9a-f]+$/i.test(hex)) {
            return null;
        }
        if (hex.length === 3 || hex.length === 4) {
            const r = parseInt(hex[0] + hex[0], 16);
            const g = parseInt(hex[1] + hex[1], 16);
            const b = parseInt(hex[2] + hex[2], 16);
            const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
            return { r, g, b, a };
        }
        if (hex.length === 6 || hex.length === 8) {
            const r = parseInt(hex.slice(0, 2), 16);
            const g = parseInt(hex.slice(2, 4), 16);
            const b = parseInt(hex.slice(4, 6), 16);
            const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
            return { r, g, b, a };
        }
        return null;
    }

    const fnMatch = trimmed.match(/^rgba?\(\s*(.+?)\s*\)$/i);
    if (!fnMatch) {
        return null;
    }
    const body = fnMatch[1];

    let rgbTokens;
    let alphaToken = null;
    if (body.includes(',')) {
        const parts = body.split(',').map(p => p.trim());
        if (parts.length !== 3 && parts.length !== 4) {
            return null;
        }
        rgbTokens = parts.slice(0, 3);
        alphaToken = parts.length === 4 ? parts[3] : null;
    } else {
        const slashParts = body.split('/');
        if (slashParts.length > 2) {
            return null;
        }
        rgbTokens = slashParts[0].trim().split(/\s+/).filter(Boolean);
        if (rgbTokens.length !== 3) {
            return null;
        }
        alphaToken = slashParts.length === 2 ? slashParts[1].trim() : null;
    }

    const r = parseRgbChannel(rgbTokens[0]);
    const g = parseRgbChannel(rgbTokens[1]);
    const b = parseRgbChannel(rgbTokens[2]);
    const a = alphaToken === null ? 1 : parseAlphaChannel(alphaToken);
    if (r === null || g === null || b === null || a === null) {
        return null;
    }
    return { r, g, b, a };
}

function linearizeSrgb(channel255) {
    const c = channel255 / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Computes W3C WCAG 2.1 relative luminance in `[0, 1]`.
 * @param {{ r: number, g: number, b: number }} rgb
 * @returns {number}
 */
export function computeRelativeLuminance({ r, g, b }) {
    return 0.2126 * linearizeSrgb(r) + 0.7152 * linearizeSrgb(g) + 0.0722 * linearizeSrgb(b);
}

/**
 * Classifies a CSS theme background/tint color as `'light'` or `'dark'`.
 * Semi-transparent tints are composited over `backdropRgb` first; missing or
 * unparseable values default to `'dark'` to match Luker's default canvas.
 * @param {string|null|undefined} cssColor
 * @param {{ r: number, g: number, b: number }} [backdropRgb]
 * @returns {'light' | 'dark'}
 */
export function classifyThemeLuminance(cssColor, backdropRgb = DEFAULT_DARK_CANVAS_RGB) {
    const parsed = parseCssRgbColor(cssColor);
    if (!parsed) {
        return 'dark';
    }
    const alpha = Math.min(1, Math.max(0, parsed.a));
    const composited = {
        r: parsed.r * alpha + backdropRgb.r * (1 - alpha),
        g: parsed.g * alpha + backdropRgb.g * (1 - alpha),
        b: parsed.b * alpha + backdropRgb.b * (1 - alpha),
    };
    return computeRelativeLuminance(composited) > WCAG_LUMINANCE_CROSSOVER ? 'light' : 'dark';
}
