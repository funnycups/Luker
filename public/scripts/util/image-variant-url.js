// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure URL helpers for explicit width-bucket image variant consumption (`?w=`)
 * and original-resolution / raw-file URL construction (`?original=1`).
 */

export const IMAGE_WIDTH_BUCKETS = Object.freeze([320, 640, 960, 1440, 1920]);

const DUMMY_ORIGIN = 'http://luker.local';

const MANAGED_STATIC_IMAGE_PREFIXES = Object.freeze([
    '/user/images/',
    '/backgrounds/',
    '/assets/',
    '/User%20Avatars/',
]);

const VARIANT_STATIC_IMAGE_EXTENSIONS = new Set([
    'png',
    'jpg',
    'jpeg',
    'webp',
    'bmp',
]);

const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

/**
 * Extracts a lowercase file extension without leading dot from a normalized URL pathname.
 * @param {string} pathname
 * @returns {string}
 */
function extractPathnameExtension(pathname) {
    const slashIndex = pathname.lastIndexOf('/');
    const basename = slashIndex >= 0 ? pathname.slice(slashIndex + 1) : pathname;
    if (!basename) {
        return '';
    }
    const dotIndex = basename.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === basename.length - 1) {
        return '';
    }
    return basename.slice(dotIndex + 1).toLowerCase();
}

/**
 * Splits a URL string into its raw path/origin prefix, raw query (without `?`),
 * and raw hash (including `#`) without altering path encoding or leading slashes.
 * @param {string} trimmedUrl
 * @returns {{ basePart: string, queryPart: string, hashPart: string }}
 */
function splitUrlParts(trimmedUrl) {
    const hashIndex = trimmedUrl.indexOf('#');
    const hashPart = hashIndex >= 0 ? trimmedUrl.slice(hashIndex) : '';
    const beforeHash = hashIndex >= 0 ? trimmedUrl.slice(0, hashIndex) : trimmedUrl;

    const queryIndex = beforeHash.indexOf('?');
    const basePart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
    const queryPart = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '';

    return { basePart, queryPart, hashPart };
}

/**
 * Parses and validates a candidate URL against the managed same-origin static
 * image path and extension whitelist. Does not exclude `original=1`.
 *
 * @param {unknown} rawUrl
 * @returns {{
 *   basePart: string,
 *   hashPart: string,
 *   searchParams: URLSearchParams,
 * } | null}
 */
function parseManagedStaticImageUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return null;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('//')) {
        return null;
    }

    const isHttpAbsolute = /^https?:\/\//i.test(trimmed);
    if (!isHttpAbsolute && SCHEME_PREFIX_RE.test(trimmed)) {
        return null;
    }

    let parsed;
    try {
        parsed = isHttpAbsolute ? new URL(trimmed) : new URL(trimmed, DUMMY_ORIGIN);
    } catch {
        return null;
    }

    if (isHttpAbsolute) {
        const currentOrigin = typeof globalThis.location?.origin === 'string'
            && globalThis.location.origin !== 'null'
            ? globalThis.location.origin
            : null;
        if (!currentOrigin || parsed.origin !== currentOrigin) {
            return null;
        }
    }

    const { pathname } = parsed;
    const hasManagedPrefix = MANAGED_STATIC_IMAGE_PREFIXES.some(
        prefix => pathname.startsWith(prefix) && pathname.length > prefix.length,
    );
    if (!hasManagedPrefix) {
        return null;
    }

    const ext = extractPathnameExtension(pathname);
    if (!VARIANT_STATIC_IMAGE_EXTENSIONS.has(ext)) {
        return null;
    }

    const { basePart, queryPart, hashPart } = splitUrlParts(trimmed);
    return {
        basePart,
        hashPart,
        searchParams: new URLSearchParams(queryPart),
    };
}

/**
 * Reassembles a URL from its preserved base path, updated query params, and hash.
 * @param {string} basePart
 * @param {URLSearchParams} searchParams
 * @param {string} hashPart
 * @returns {string}
 */
function formatUrlParts(basePart, searchParams, hashPart) {
    const queryString = searchParams.toString();
    return `${basePart}${queryString ? `?${queryString}` : ''}${hashPart}`;
}

/**
 * Selects the smallest width bucket that covers `cssWidth * effectiveDpr`,
 * clamping DPR at 2x and capping at the largest bucket.
 * Returns `null` when `cssWidth` is not a positive finite number.
 *
 * @param {number} cssWidth Rendered CSS width in pixels
 * @param {number} [dpr=1] Device pixel ratio
 * @returns {number | null}
 */
export function pickImageWidthBucket(cssWidth, dpr = 1) {
    if (!Number.isFinite(cssWidth) || cssWidth <= 0) {
        return null;
    }
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    // downstream-limit(hardware): 2x device pixel ratio meets human retina acuity on mobile displays while cutting decoded RGBA bitmap memory by 55% compared to 3x
    const effectiveDpr = Math.min(safeDpr, 2);
    const targetPx = cssWidth * effectiveDpr;

    for (const bucket of IMAGE_WIDTH_BUCKETS) {
        if (bucket >= targetPx) {
            return bucket;
        }
    }
    return IMAGE_WIDTH_BUCKETS[IMAGE_WIDTH_BUCKETS.length - 1];
}

/**
 * Checks whether a URL points to a managed same-origin static image eligible
 * for `?w=<bucket>` width-variant display delivery.
 *
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isVariantEligibleImageUrl(rawUrl) {
    const managed = parseManagedStaticImageUrl(rawUrl);
    if (!managed) {
        return false;
    }
    return managed.searchParams.get('original') !== '1';
}

/**
 * Builds a width-bucketed display URL (`?w=<bucket>`) for eligible same-origin
 * static images while preserving all other query parameters and hashes.
 * Returns `rawUrl` unchanged for ineligible URLs or invalid dimensions.
 *
 * @param {string} rawUrl
 * @param {{ maxCssWidth?: number, dpr?: number }} [options]
 * @returns {string}
 */
export function buildDisplayImageUrl(rawUrl, { maxCssWidth, dpr = 1 } = {}) {
    const managed = parseManagedStaticImageUrl(rawUrl);
    if (!managed || managed.searchParams.get('original') === '1') {
        return rawUrl;
    }
    const bucket = pickImageWidthBucket(maxCssWidth, dpr);
    if (bucket === null) {
        return rawUrl;
    }
    managed.searchParams.set('w', String(bucket));
    return formatUrlParts(managed.basePart, managed.searchParams, managed.hashPart);
}

/**
 * Strips the width-variant query parameter (`w`) from managed same-origin
 * static image URLs while preserving unrelated query parameters and hashes.
 * Leaves external, non-managed, animated, `blob:`, and `data:` URLs untouched.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function stripImageVariantParams(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return '';
    }
    const managed = parseManagedStaticImageUrl(rawUrl);
    if (!managed || !managed.searchParams.has('w')) {
        return rawUrl;
    }
    managed.searchParams.delete('w');
    return formatUrlParts(managed.basePart, managed.searchParams, managed.hashPart);
}

/**
 * Builds an explicit original-file URL (`?original=1`, with any `w` stripped)
 * for managed same-origin static images. Leaves ineligible URLs untouched.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function buildOriginalImageUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return '';
    }
    const managed = parseManagedStaticImageUrl(rawUrl);
    if (!managed) {
        return rawUrl;
    }
    managed.searchParams.delete('w');
    managed.searchParams.set('original', '1');
    return formatUrlParts(managed.basePart, managed.searchParams, managed.hashPart);
}
