// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

/**
 * Returns the canonical `http`/`https` origin (`scheme://host[:port]`, with
 * default ports dropped) for `rawUrl`, or an empty string when `rawUrl` is
 * missing, invalid, or uses another scheme.
 * @param {string | null | undefined} rawUrl
 * @returns {string}
 */
export function normalizeHttpOrigin(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
        return '';
    }
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return '';
        }
        return parsed.origin;
    } catch {
        return '';
    }
}

const SAME_ORIGIN_APP_PERMISSIONS = new Set([
    'notifications',
    'clipboard-sanitized-write',
    'clipboard-read',
    'fullscreen',
]);

const ALLOWED_MEDIA_TYPES = new Set(['video', 'audio']);
const ALLOWED_MEDIA_TYPE_VALUES = new Set(['video', 'audio', 'unknown']);

/**
 * Returns true only when requesting `'media'` permission from an `http`/`https`
 * origin whose scheme, host, and effective port match `activeLocalOrigin`.
 * @param {string} permission
 * @param {string | null | undefined} originUrl
 * @param {string | null | undefined} activeLocalOrigin
 * @param {{ mediaTypes?: string[], mediaType?: string } | null | undefined} [details]
 * @returns {boolean}
 */
export function isAllowedDesktopMediaPermission(permission, originUrl, activeLocalOrigin, details = null) {
    if (permission !== 'media') {
        return false;
    }
    if (Array.isArray(details?.mediaTypes) && (details.mediaTypes.length === 0 || !details.mediaTypes.every(t => ALLOWED_MEDIA_TYPES.has(t)))) {
        return false;
    }
    if (typeof details?.mediaType === 'string' && details.mediaType.length > 0 && !ALLOWED_MEDIA_TYPE_VALUES.has(details.mediaType)) {
        return false;
    }
    const activeOrigin = normalizeHttpOrigin(activeLocalOrigin);
    if (!activeOrigin) {
        return false;
    }
    return normalizeHttpOrigin(originUrl) === activeOrigin;
}

/**
 * Resolves the requesting URL or origin from Electron permission handler
 * details, preserving opaque `'null'` origins and falling back to
 * `webContents.getURL()` only when `details` is absent.
 * @param {{ securityOrigin?: string, frame?: { origin?: string }, requestingUrl?: string } | null | undefined} details
 * @param {{ getURL?: () => string } | null | undefined} webContents
 * @returns {string}
 */
export function resolvePermissionRequestUrl(details, webContents) {
    if (typeof details?.securityOrigin === 'string' && details.securityOrigin.length > 0) {
        return details.securityOrigin;
    }
    if (typeof details?.frame?.origin === 'string' && details.frame.origin.length > 0) {
        return details.frame.origin;
    }
    if (typeof details?.requestingUrl === 'string' && details.requestingUrl.length > 0) {
        return details.requestingUrl;
    }
    if (!details) {
        return webContents?.getURL?.() || '';
    }
    return '';
}

/**
 * Returns true when `permission` is allowed for the active Luker origin and,
 * if provided, its matching `embeddingOrigin`.
 * @param {string} permission
 * @param {string | null | undefined} originUrl
 * @param {string | null | undefined} activeLocalOrigin
 * @param {string | null | undefined} embeddingOrigin
 * @param {{ mediaTypes?: string[], mediaType?: string } | null | undefined} [details]
 * @returns {boolean}
 */
export function isAllowedSessionPermission(permission, originUrl, activeLocalOrigin, embeddingOrigin, details = null) {
    const activeOrigin = normalizeHttpOrigin(activeLocalOrigin);
    if (!activeOrigin) {
        return false;
    }
    if (typeof embeddingOrigin === 'string' && embeddingOrigin.length > 0
        && normalizeHttpOrigin(embeddingOrigin) !== activeOrigin) {
        return false;
    }
    if (permission === 'media') {
        return isAllowedDesktopMediaPermission(permission, originUrl, activeOrigin, details);
    }
    if (SAME_ORIGIN_APP_PERMISSIONS.has(permission)) {
        return normalizeHttpOrigin(originUrl) === activeOrigin;
    }
    return false;
}
