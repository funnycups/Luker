// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import crypto from 'node:crypto';

export const OFFICIAL_UPDATE_REPOSITORY = Object.freeze({
    owner: 'funnycups',
    repo: 'Luker',
});

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Resolves an optional loopback-only test origin when the e2e test harness
 * explicitly enables both `LUKER_DESKTOP_SKIP_OPEN_INSTALLER=1` and a local
 * `LUKER_GITHUB_API_BASE` stub. Production runs always return `null`.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function resolveAllowedTestUpdateOrigin(env = process.env) {
    if (env?.LUKER_DESKTOP_SKIP_OPEN_INSTALLER !== '1') {
        return null;
    }
    const rawBase = String(env?.LUKER_GITHUB_API_BASE || '').trim();
    if (!rawBase) {
        return null;
    }
    let parsed;
    try {
        parsed = new URL(rawBase);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
    }
    if (parsed.username || parsed.password) {
        return null;
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        return null;
    }
    return parsed.origin;
}

function isOfficialGithubReleaseDownloadUrl(url, repository = OFFICIAL_UPDATE_REPOSITORY) {
    if (url.protocol !== 'https:' || url.port !== '') {
        return false;
    }
    if (url.hostname.toLowerCase() !== 'github.com') {
        return false;
    }
    const expectedPrefix = `/${repository.owner}/${repository.repo}/releases/download/`.toLowerCase();
    if (!url.pathname.toLowerCase().startsWith(expectedPrefix)) {
        return false;
    }
    const tail = url.pathname.slice(expectedPrefix.length);
    if (!tail) {
        return false;
    }
    const rawSegments = tail.split('/');
    if (rawSegments.length < 2) {
        return false;
    }
    for (const rawSegment of rawSegments) {
        if (!rawSegment) {
            return false;
        }
        let decoded;
        try {
            decoded = decodeURIComponent(rawSegment);
        } catch {
            return false;
        }
        if (
            !decoded
            || decoded === '.'
            || decoded === '..'
            || decoded.includes('/')
            || decoded.includes('\\')
            || CONTROL_CHAR_RE.test(decoded)
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Validates the initial installer download URL before any network request is
 * made. Production enforces HTTPS on the official repository's GitHub Releases
 * download path.
 * @param {string} rawUrl
 * @param {{ repository?: { owner: string, repo: string }, allowedTestOrigin?: string | null }} [options]
 * @returns {URL}
 */
export function validateInitialUpdateUrl(
    rawUrl,
    { repository = OFFICIAL_UPDATE_REPOSITORY, allowedTestOrigin = null } = {},
) {
    const raw = String(rawUrl || '').trim();
    if (!raw) {
        throw new Error('The update download URL is empty.');
    }
    let url;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`The update download URL is not a valid URL: ${raw}`);
    }
    if (url.username || url.password) {
        throw new Error('Refusing update download URL containing embedded credentials.');
    }
    if (allowedTestOrigin && (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === allowedTestOrigin) {
        return url;
    }
    if (url.protocol !== 'https:') {
        throw new Error(`Refusing to download an update from a non-HTTPS URL: ${url.href}`);
    }
    if (!isOfficialGithubReleaseDownloadUrl(url, repository)) {
        throw new Error(`Refusing to download an update from an untrusted URL: ${url.href}`);
    }
    return url;
}

/**
 * Validates a single-segment target installer filename, rejecting empty/dot
 * names, path separators, colons, control characters, and Windows reserved
 * device names.
 * @param {string} rawName
 * @returns {string}
 */
export function validateUpdateFileName(rawName) {
    const name = String(rawName ?? '');
    if (!name || !name.trim() || name === '.' || name === '..') {
        throw new Error(`The update download has no usable file name: ${name}`);
    }
    if (name.includes('/') || name.includes('\\') || name.includes(':') || CONTROL_CHAR_RE.test(name)) {
        throw new Error(`The update download file name contains forbidden characters: ${name}`);
    }
    const stem = name.split('.')[0].replace(/\s+$/, '');
    if (WINDOWS_RESERVED_DEVICE_RE.test(stem)) {
        throw new Error(`The update download file name uses a reserved device name: ${name}`);
    }
    return name;
}

/**
 * Extracts and validates the target installer filename from the verified
 * `updateUrl` pathname tail, rejecting any renderer-supplied `rawName` that
 * attempts to rename the asset or alter its extension.
 * @param {URL | string} updateUrl
 * @param {string | null | undefined} [rawName]
 * @returns {string}
 */
export function resolveUpdateFileName(updateUrl, rawName = undefined) {
    const parsed = updateUrl instanceof URL ? updateUrl : new URL(String(updateUrl));
    const rawTail = parsed.pathname.split('/').pop() || '';
    let decodedTail;
    try {
        decodedTail = decodeURIComponent(rawTail);
    } catch {
        throw new Error(`The update download URL has an invalid asset name: ${rawTail}`);
    }
    const urlFileName = validateUpdateFileName(decodedTail);
    if (rawName !== undefined && rawName !== null && String(rawName) !== '') {
        const requestedName = validateUpdateFileName(String(rawName));
        if (requestedName !== urlFileName) {
            throw new Error(`The requested update file name "${requestedName}" does not match the release asset "${urlFileName}".`);
        }
    }
    return urlFileName;
}

/**
 * Builds a unique temporary partial download path next to `finalPath` so
 * concurrent downloads cannot overwrite each other's in-flight file.
 * @param {string} finalPath
 * @returns {string}
 */
export function buildPartialDownloadPath(finalPath) {
    return `${finalPath}.${crypto.randomUUID()}.part`;
}
