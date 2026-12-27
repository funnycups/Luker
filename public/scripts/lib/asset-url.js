// SPDX-License-Identifier: AGPL-3.0-or-later

const BUILT_IN_IMMUTABLE_PREFIXES = [
    '/scripts/',
    '/locales/',
    '/css/',
    '/webfonts/',
    '/lib/',
    '/img/',
];

const EXTERNAL_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const PARSE_ORIGIN = 'http://local.invalid';

function getAssetBase() {
    const raw = globalThis.__LUKER_ASSET_BASE__;
    if (typeof raw !== 'string') {
        return '';
    }
    return raw.trim().replace(/\/+$/, '');
}

function getDocumentBasePath() {
    const baseUri = globalThis.document?.baseURI;
    if (typeof baseUri !== 'string' || baseUri.length === 0) {
        return '';
    }
    let basePath;
    try {
        // Parse inside try/catch rather than URL.canParse because older runtimes and jsdom 20 (whatwg-url 11) lack URL.canParse.
        basePath = new URL('./', baseUri).pathname;
    } catch {
        return '';
    }
    return basePath === '/' ? '' : basePath.replace(/\/+$/, '');
}

function normalizeLocalAssetUrl(rawPath) {
    const trimmed = String(rawPath ?? '').trim();
    if (!trimmed || EXTERNAL_URL_RE.test(trimmed)) {
        return null;
    }
    const candidate = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    const parsed = new URL(candidate, PARSE_ORIGIN);
    return {
        pathname: parsed.pathname,
        suffix: `${parsed.search}${parsed.hash}`,
    };
}

/**
 * Returns true for built-in static asset paths safe to serve with immutable caching.
 * Strictly excludes third-party extensions and user custom CSS.
 * @param {string} urlPath
 * @returns {boolean}
 */
export function isBuiltInImmutablePath(urlPath) {
    const normalized = normalizeLocalAssetUrl(urlPath);
    if (!normalized) {
        return false;
    }
    let decoded;
    try {
        decoded = decodeURIComponent(normalized.pathname);
    } catch {
        return false;
    }
    const canonical = new URL(decoded.startsWith('/') ? decoded : `/${decoded}`, PARSE_ORIGIN)
        .pathname
        .toLowerCase();
    if (canonical === '/css/user.css') {
        return false;
    }
    if (canonical === '/scripts/extensions/third-party' || canonical.startsWith('/scripts/extensions/third-party/')) {
        return false;
    }
    return BUILT_IN_IMMUTABLE_PREFIXES.some((prefix) => canonical.startsWith(prefix));
}

/**
 * Resolves a built-in public asset path against `__LUKER_ASSET_BASE__` when active
 * (excluding third-party extensions and `css/user.css`), or against `document.baseURI` / `'/'`.
 * @param {string} relPath
 * @returns {string}
 */
export function resolvePublicAssetUrl(relPath) {
    const trimmed = String(relPath ?? '').trim();
    if (!trimmed) {
        return '';
    }
    if (EXTERNAL_URL_RE.test(trimmed)) {
        return trimmed;
    }
    const normalized = normalizeLocalAssetUrl(trimmed);
    if (!normalized) {
        return trimmed;
    }
    const assetPath = `${normalized.pathname}${normalized.suffix}`;
    const assetBase = getAssetBase();
    if (assetBase) {
        if (normalized.pathname === assetBase || normalized.pathname.startsWith(`${assetBase}/`)) {
            return assetPath;
        }
        if (isBuiltInImmutablePath(normalized.pathname)) {
            return `${assetBase}${assetPath}`;
        }
        return assetPath;
    }
    const basePath = getDocumentBasePath();
    return `${basePath}${assetPath}`;
}

/**
 * Normalizes a public-relative stylesheet path to a clean POSIX relative key
 * (e.g. `"/scripts/lens-shared/select.css"` -> `"scripts/lens-shared/select.css"`).
 * @param {string} relPath
 * @returns {string}
 */
function normalizeStylesheetRelPath(relPath) {
    return String(relPath ?? '')
        .trim()
        .replace(/^(?:\.\/|\/)+/, '')
        .replace(/[?#].*$/, '');
}

/**
 * Finds an already-mounted `<link rel="stylesheet">` in `doc` that provides `relPath`,
 * matching either a direct stylesheet `<link href="...<relPath>">` or a merged
 * stylesheet bundle carrying `data-luker-bundled-styles`.
 * @param {Document | null | undefined} doc
 * @param {string} relPath
 * @returns {HTMLLinkElement | null}
 */
export function findLoadedStylesheetLink(doc, relPath) {
    if (!doc?.head) {
        return null;
    }
    const normalized = normalizeStylesheetRelPath(relPath);
    if (!normalized) {
        return null;
    }
    const direct = doc.querySelector(`link[href*="${normalized}"]`);
    if (direct) {
        return /** @type {HTMLLinkElement} */ (direct);
    }
    const bundledLinks = doc.querySelectorAll('link[data-luker-bundled-styles]');
    for (const link of bundledLinks) {
        const sources = String(link.getAttribute('data-luker-bundled-styles') || '')
            .split(/\s+/)
            .filter(Boolean);
        if (sources.includes(normalized)) {
            return /** @type {HTMLLinkElement} */ (link);
        }
    }
    return null;
}
