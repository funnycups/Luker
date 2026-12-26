import path from 'node:path';
import { Buffer } from 'node:buffer';

import { parse as parseCss } from '@adobe/css-tools';

import { isPrivateIpAddress } from '../private-request-filter.js';
import { FontValidationError } from './errors.js';

// downstream-limit(transport): caps untrusted remote font stylesheet text buffer at 2 MiB before CSS AST parsing to protect V8 heap
export const MAX_FONT_CSS_BYTES = 2 * 1024 * 1024;
// downstream-limit(protocol): bounds HTTP 3xx redirect hops per remote font import against upstream redirect loops
export const MAX_FONT_REDIRECTS = 3;

export const ALLOWED_FONT_EXTENSIONS = Object.freeze(['woff2', 'woff', 'ttf', 'otf']);
const ALLOWED_FONT_EXTENSION_SET = new Set(ALLOWED_FONT_EXTENSIONS);

const CSS_FORMAT_BY_EXTENSION = Object.freeze({
    woff2: 'woff2',
    woff: 'woff',
    ttf: 'truetype',
    otf: 'opentype',
});

const ALLOWED_CSS_FORMATS = new Set(['woff2', 'woff', 'truetype', 'opentype']);
const ALLOWED_FONT_DISPLAY = new Set(['auto', 'block', 'swap', 'fallback', 'optional']);
const ALLOWED_FONT_STRETCH_KEYWORDS = new Set([
    'normal',
    'ultra-condensed',
    'extra-condensed',
    'condensed',
    'semi-condensed',
    'semi-expanded',
    'expanded',
    'extra-expanded',
    'ultra-expanded',
]);

const UNSAFE_FAMILY_CHARS_RE = /[\x00-\x1f\x7f;{}@\\"'<>()[\]\r\n,]/;
const UNICODE_RANGE_ITEM_RE = /^U\+[0-9A-Fa-f]{1,6}(?:-[0-9A-Fa-f]{1,6}|\?{1,5})?$/;
const WEIGHT_SINGLE_RE = /^(?:normal|bold|[1-9]\d{0,2}|1000)$/i;
const WEIGHT_RANGE_RE = /^([1-9]\d{0,2}|1000)\s+([1-9]\d{0,2}|1000)$/;
const STYLE_OBLIQUE_RE = /^oblique(?:\s+(-?\d{1,2}(?:\.\d+)?)deg(?:\s+(-?\d{1,2}(?:\.\d+)?)deg)?)?$/i;
const PERCENT_SINGLE_RE = /^\d{1,3}(?:\.\d+)?%$/;
const PERCENT_RANGE_RE = /^\d{1,3}(?:\.\d+)?%\s+\d{1,3}(?:\.\d+)?%$/;

/**
 * Maps a normalized font file extension (`woff2`, `woff`, `ttf`, `otf`) to CSS `@font-face` format().
 * @param {string} ext
 * @returns {string | null}
 */
export function extensionToCssFormat(ext) {
    const normalized = String(ext || '').trim().toLowerCase().replace(/^\./, '');
    return CSS_FORMAT_BY_EXTENSION[normalized] || null;
}

/**
 * Extracts a supported font extension (without leading dot) from a filename or URL pathname.
 * @param {string} nameOrPath
 * @returns {'woff2'|'woff'|'ttf'|'otf'|null}
 */
export function extractAllowedFontExtension(nameOrPath) {
    if (typeof nameOrPath !== 'string' || !nameOrPath) return null;
    const ext = path.extname(nameOrPath).toLowerCase().replace(/^\./, '');
    if (ALLOWED_FONT_EXTENSION_SET.has(ext)) {
        return /** @type {'woff2'|'woff'|'ttf'|'otf'} */ (ext);
    }
    return null;
}

/**
 * Detects a binary font format from its magic bytes.
 * Returns null for unrecognized binaries, TTC font collections, HTML, or truncated buffers.
 * @param {Buffer | Uint8Array} bytes
 * @returns {'woff2'|'woff'|'ttf'|'otf'|null}
 */
export function detectFontBinaryFormat(bytes) {
    if (!bytes || bytes.length < 4) return null;
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const b0 = buf[0];
    const b1 = buf[1];
    const b2 = buf[2];
    const b3 = buf[3];

    // wOF2
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) {
        return 'woff2';
    }
    // wOFF
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x46) {
        return 'woff';
    }
    // OTTO (CFF OpenType)
    if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) {
        return 'otf';
    }
    // TrueType sfnt: 0x00010000, 'true', or 'typ1'
    if (
        (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00)
        || (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65)
        || (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31)
    ) {
        return 'ttf';
    }

    return null;
}

function normalizeHostname(hostname) {
    if (typeof hostname !== 'string') return '';
    return hostname.trim().toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
}

/**
 * Returns true if a URL hostname is literal localhost or a private/loopback/link-local IP.
 * @param {string} hostname
 * @returns {boolean}
 */
export function isBlockedFaceHost(hostname) {
    const bare = normalizeHostname(hostname);
    if (!bare) return true;
    if (bare === 'localhost' || bare.endsWith('.localhost')) {
        return true;
    }
    return isPrivateIpAddress(bare);
}

/**
 * Validates a user-provided remote font URL (CSS stylesheet or direct font binary URL).
 * @param {unknown} rawUrl
 * @returns {{ url: string, parsed: URL }}
 */
export function validateRemoteFontUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        throw new FontValidationError('Font URL is required.', { code: 'missing_url' });
    }
    const trimmed = rawUrl.trim();
    if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
        throw new FontValidationError('Font URL contains invalid characters.', { code: 'invalid_url' });
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new FontValidationError('Font URL is not a valid URL.', { code: 'invalid_url' });
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new FontValidationError('Only HTTP and HTTPS font URLs are supported.', { code: 'unsupported_protocol' });
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw new FontValidationError('Font URLs containing embedded credentials are not allowed.', { code: 'url_credentials_forbidden' });
    }
    const bareHost = normalizeHostname(parsed.hostname);
    if (!bareHost || /\s/.test(bareHost)) {
        throw new FontValidationError('Font URL hostname is invalid.', { code: 'invalid_url' });
    }

    parsed.hash = '';
    return { url: parsed.toString(), parsed };
}

function stripOuterQuotes(raw) {
    let value = String(raw || '').trim();
    if (
        (value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith('\'') && value.endsWith('\''))
    ) {
        value = value.slice(1, -1).trim();
    }
    return value;
}

function sanitizeExtractedFamilyName(raw) {
    const stripped = stripOuterQuotes(raw).replace(/\s+/g, ' ').trim();
    if (!stripped || UNSAFE_FAMILY_CHARS_RE.test(stripped)) {
        return '';
    }
    return stripped;
}

/**
 * Splits a CSS value on top-level commas outside quotes and parentheses.
 * @param {string} raw
 * @returns {string[]}
 */
function splitTopLevelCommas(raw) {
    const parts = [];
    let current = '';
    let depth = 0;
    let quote = '';

    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quote) {
            current += ch;
            if (ch === '\\' && i + 1 < raw.length) {
                current += raw[i + 1];
                i += 1;
            } else if (ch === quote) {
                quote = '';
            }
            continue;
        }
        if (ch === '"' || ch === '\'') {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '(') {
            depth += 1;
            current += ch;
            continue;
        }
        if (ch === ')') {
            depth = Math.max(0, depth - 1);
            current += ch;
            continue;
        }
        if (ch === ',' && depth === 0) {
            if (current.trim()) parts.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }

    if (current.trim()) {
        parts.push(current.trim());
    }
    return parts;
}

/**
 * Parses a `@font-face` `src` descriptor value, returning only safe `http:`/`https:` URL entries.
 * Drops `local(...)`, `data:` URIs, private/loopback hosts, and malformed items.
 * @param {string} rawSrc
 * @param {string} baseUrl
 * @returns {Array<{ url: string, format?: string }>}
 */
function sanitizeSrcDescriptor(rawSrc, baseUrl) {
    const entries = [];
    const parts = splitTopLevelCommas(rawSrc);

    for (const part of parts) {
        const urlMatch = part.match(/^url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)(.*)$/i);
        if (!urlMatch) {
            continue;
        }
        const rawTarget = (urlMatch[1] || urlMatch[2] || urlMatch[3] || '').trim();
        const rest = (urlMatch[4] || '').trim();
        if (!rawTarget || /[\x00-\x1f\x7f\s"'<>\\]/.test(rawTarget)) {
            continue;
        }

        let resolved;
        try {
            resolved = new URL(rawTarget, baseUrl);
        } catch {
            continue;
        }

        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
            continue;
        }
        if (resolved.username !== '' || resolved.password !== '') {
            continue;
        }
        if (isBlockedFaceHost(resolved.hostname)) {
            continue;
        }
        resolved.hash = '';
        const finalUrl = resolved.toString();
        if (/[\x00-\x1f\x7f"'\\()<>]/.test(finalUrl)) {
            continue;
        }

        let format = null;
        if (rest) {
            const fmtMatch = rest.match(/format\(\s*(?:"([^"]+)"|'([^']+)'|([a-zA-Z0-9_-]+))\s*\)/i);
            if (fmtMatch) {
                const candidate = (fmtMatch[1] || fmtMatch[2] || fmtMatch[3] || '').trim().toLowerCase();
                if (ALLOWED_CSS_FORMATS.has(candidate)) {
                    format = candidate;
                }
            }
        }
        if (!format) {
            const inferredExt = extractAllowedFontExtension(resolved.pathname);
            if (inferredExt) {
                format = extensionToCssFormat(inferredExt);
            }
        }

        entries.push(format ? { url: finalUrl, format } : { url: finalUrl });
    }

    return entries;
}

function sanitizeFontWeight(raw) {
    const value = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!value) return null;
    if (WEIGHT_SINGLE_RE.test(value)) {
        return value.toLowerCase();
    }
    const rangeMatch = value.match(WEIGHT_RANGE_RE);
    if (rangeMatch) {
        const min = Number(rangeMatch[1]);
        const max = Number(rangeMatch[2]);
        if (min >= 1 && max <= 1000 && min <= max) {
            return `${min} ${max}`;
        }
    }
    return null;
}

function sanitizeFontStyle(raw) {
    const value = String(raw || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (value === 'normal' || value === 'italic') {
        return value;
    }
    const obliqueMatch = value.match(STYLE_OBLIQUE_RE);
    if (obliqueMatch) {
        if (obliqueMatch[1] === undefined) return 'oblique';
        const a = Number(obliqueMatch[1]);
        const b = obliqueMatch[2] !== undefined ? Number(obliqueMatch[2]) : null;
        if (a >= -90 && a <= 90 && (b === null || (b >= -90 && b <= 90))) {
            return b === null ? `oblique ${a}deg` : `oblique ${a}deg ${b}deg`;
        }
    }
    return null;
}

function sanitizeFontStretch(raw) {
    const value = String(raw || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!value) return null;
    if (ALLOWED_FONT_STRETCH_KEYWORDS.has(value)) return value;
    if (PERCENT_SINGLE_RE.test(value) || PERCENT_RANGE_RE.test(value)) return value;
    return null;
}

function sanitizeFontDisplay(raw) {
    const value = String(raw || '').trim().toLowerCase();
    return ALLOWED_FONT_DISPLAY.has(value) ? value : 'swap';
}

function sanitizeUnicodeRange(raw) {
    const parts = String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) return null;
    for (const item of parts) {
        if (!UNICODE_RANGE_ITEM_RE.test(item)) {
            return null;
        }
    }
    return parts.join(', ');
}

/**
 * Parses a remote CSS stylesheet and extracts only sanitized, whitelisted `@font-face` declarations,
 * grouped by `originalFamily` in source order. Drops all non-`@font-face` rules and unsafe descriptors.
 * @param {string} cssText Raw CSS text.
 * @param {string} baseUrl Final fetched URL of the stylesheet for resolving relative font URLs.
 * @returns {{ families: Array<{ originalFamily: string, faces: Array<object> }> }}
 */
export function parseSanitizedFontFaces(cssText, baseUrl) {
    if (typeof cssText !== 'string' || !cssText.trim()) {
        throw new FontValidationError('Font stylesheet is empty.', { code: 'empty_stylesheet' });
    }
    validateRemoteFontUrl(baseUrl);

    const ast = parseCss(cssText, { silent: true });
    const rules = ast?.stylesheet?.rules;
    if (!Array.isArray(rules) || rules.length === 0) {
        throw new FontValidationError('No valid @font-face rules found in stylesheet.', { code: 'no_font_faces' });
    }

    /** @type {Map<string, Array<object>>} */
    const grouped = new Map();

    for (const rule of rules) {
        if (rule?.type !== 'font-face' || !Array.isArray(rule.declarations)) {
            continue;
        }

        let family = '';
        let srcEntries = [];
        let weight = null;
        let style = null;
        let stretch = null;
        let display = 'swap';
        let unicodeRange = null;

        for (const decl of rule.declarations) {
            if (decl?.type !== 'declaration' || typeof decl.property !== 'string' || typeof decl.value !== 'string') {
                continue;
            }
            const prop = decl.property.trim().toLowerCase();
            const val = decl.value.trim();
            if (!val) continue;

            switch (prop) {
                case 'font-family': {
                    const cleanFamily = sanitizeExtractedFamilyName(val);
                    if (cleanFamily) family = cleanFamily;
                    break;
                }
                case 'src': {
                    const parsedSrc = sanitizeSrcDescriptor(val, baseUrl);
                    if (parsedSrc.length > 0) srcEntries = parsedSrc;
                    break;
                }
                case 'font-weight': {
                    const cleanWeight = sanitizeFontWeight(val);
                    if (cleanWeight) weight = cleanWeight;
                    break;
                }
                case 'font-style': {
                    const cleanStyle = sanitizeFontStyle(val);
                    if (cleanStyle) style = cleanStyle;
                    break;
                }
                case 'font-stretch': {
                    const cleanStretch = sanitizeFontStretch(val);
                    if (cleanStretch) stretch = cleanStretch;
                    break;
                }
                case 'font-display': {
                    display = sanitizeFontDisplay(val);
                    break;
                }
                case 'unicode-range': {
                    const cleanRange = sanitizeUnicodeRange(val);
                    if (cleanRange) unicodeRange = cleanRange;
                    break;
                }
                default:
                    // Ignore all non-whitelisted properties
                    break;
            }
        }

        if (!family || srcEntries.length === 0) {
            continue;
        }

        /** @type {Record<string, any>} */
        const face = {
            src: srcEntries,
            display,
        };
        if (weight) face.weight = weight;
        if (style) face.style = style;
        if (stretch) face.stretch = stretch;
        if (unicodeRange) face.unicodeRange = unicodeRange;

        if (!grouped.has(family)) {
            grouped.set(family, []);
        }
        grouped.get(family).push(face);
    }

    const families = [];
    for (const [originalFamily, faces] of grouped.entries()) {
        if (faces.length > 0) {
            families.push({ originalFamily, faces });
        }
    }

    if (families.length === 0) {
        throw new FontValidationError('No valid @font-face rules with public HTTP/HTTPS font URLs were found in the stylesheet.', {
            code: 'no_font_faces',
        });
    }

    return { families };
}
