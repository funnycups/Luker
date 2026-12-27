import path from 'node:path';

import express from 'express';

import { PUBLIC_DIRECTORIES } from '../constants.js';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CASE_SENSITIVE_FS = process.platform === 'linux';

/**
 * Exact `public/` asset paths required by `/login`, PWA metadata, and browser favicons
 * before authentication. Application code, bundles, built-in extensions, and third-party
 * extensions must never appear here.
 */
const EXACT_PRE_AUTH_PUBLIC_ASSETS = new Set([
    '/robots.txt',
    '/manifest.json',
    '/favicon.ico',
    '/favicon.svg',
    '/favicon.png',
    '/favicon-dark.svg',
    '/favicon-dark.png',
    '/st.ico',
    '/st-launcher.ico',
    '/style.css',
    '/lib/dialog-polyfill.css',
    '/lib/jquery-3.5.1.min.js',
    '/scripts/login.js',
    '/scripts/a11y.js',
    '/scripts/favicon-theme.js',
    '/img/logo.png',
    '/img/logo-dark.png',
    '/img/logo-light.png',
    '/img/user-default.png',
    '/img/down-arrow.svg',
    '/img/times-circle.svg',
    '/img/apple-icon-57x57.png',
    '/img/apple-icon-72x72.png',
    '/img/apple-icon-114x114.png',
    '/img/apple-icon-144x144.png',
    '/img/apple-icon-192x192.png',
    '/img/apple-icon-512x512.png',
]);

const PRE_AUTH_WEBFONT_EXTENSIONS = new Set(['.css', '.woff', '.woff2', '.ttf']);

/**
 * Decodes and validates a request path targeting a `public/` static file.
 * Rejects malformed percent-encoding, control characters, backslashes, empty segments,
 * traversal segments, and dot-prefixed segments.
 *
 * @param {string} rawPath
 * @returns {string | null}
 */
export function normalizePublicRequestPath(rawPath) {
    if (typeof rawPath !== 'string' || rawPath.length === 0) {
        return null;
    }

    let decoded;
    try {
        decoded = decodeURIComponent(rawPath);
    } catch {
        return null;
    }

    if (!decoded || decoded.includes('\\') || CONTROL_CHAR_RE.test(decoded)) {
        return null;
    }

    const trimmed = decoded.startsWith('/') ? decoded.slice(1) : decoded;
    if (!trimmed) {
        return null;
    }

    const segments = trimmed.split('/');
    if (segments.some(seg => seg.length === 0 || seg.startsWith('.'))) {
        return null;
    }

    return `/${segments.join('/')}`;
}

/**
 * Checks whether a normalized POSIX path under `public/` is allowed to be served
 * to unauthenticated requests (for the login page and browser metadata).
 *
 * @param {string} normalizedPath
 * @returns {boolean}
 */
export function isPreAuthPublicAssetPath(normalizedPath) {
    if (EXACT_PRE_AUTH_PUBLIC_ASSETS.has(normalizedPath)) {
        return true;
    }

    if (normalizedPath.startsWith('/css/')) {
        return path.posix.extname(normalizedPath).toLowerCase() === '.css';
    }

    if (normalizedPath.startsWith('/webfonts/')) {
        return PRE_AUTH_WEBFONT_EXTENSIONS.has(path.posix.extname(normalizedPath).toLowerCase());
    }

    return false;
}

/**
 * Checks whether `candidate` equals `root` or lies strictly inside `root`,
 * matching host filesystem case-sensitivity semantics.
 *
 * @param {string} root Resolved absolute directory path
 * @param {string} candidate Resolved absolute candidate path
 * @returns {boolean}
 */
function isPathEqualOrInside(root, candidate) {
    const resolvedRoot = path.resolve(root);
    const resolvedCandidate = path.resolve(candidate);
    const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;

    if (CASE_SENSITIVE_FS) {
        return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(prefix);
    }

    const lowerRoot = resolvedRoot.toLowerCase();
    const lowerPrefix = prefix.toLowerCase();
    const lowerCandidate = resolvedCandidate.toLowerCase();
    return lowerCandidate === lowerRoot || lowerCandidate.startsWith(lowerPrefix);
}

/**
 * Creates middleware serving only the minimal `public/` assets needed by `/login`
 * when a request is not yet authenticated.
 *
 * Authenticated requests (and single-user mode where `setUserDataMiddleware` sets `req.user`)
 * pass through to the post-auth webpack and static pipeline untouched.
 *
 * @param {string} publicRoot Resolved path to the `public` directory
 * @returns {import('express').RequestHandler}
 */
export function createPreAuthPublicAssetsMiddleware(publicRoot) {
    const resolvedPublicRoot = path.resolve(publicRoot);
    const staticServe = express.static(resolvedPublicRoot, {
        dotfiles: 'deny',
        index: false,
    });

    return function preAuthPublicAssetsMiddleware(req, res, next) {
        if (req.user) {
            return next();
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }

        const normalizedPath = normalizePublicRequestPath(req.path);
        if (!normalizedPath || !isPreAuthPublicAssetPath(normalizedPath)) {
            return next();
        }

        return staticServe(req, res, next);
    };
}

/**
 * Creates the post-auth `public/` static middleware that excludes third-party global
 * extensions so every `/scripts/extensions/third-party/*` request goes through the single
 * authenticated extension router (`src/users/static-router.js`) with feature-flag gating,
 * per-user override precedence, symlink containment, and dotfile rejection.
 *
 * @param {string} publicRoot Resolved path to the `public` directory
 * @param {object} [options]
 * @param {() => string} [options.getGlobalExtensionsRoot]
 * @returns {import('express').RequestHandler}
 */
export function createProtectedPublicStaticMiddleware(
    publicRoot,
    { getGlobalExtensionsRoot = () => PUBLIC_DIRECTORIES.globalExtensions } = {},
) {
    const resolvedPublicRoot = path.resolve(publicRoot);
    const defaultGlobalExtensionsRoot = path.resolve(resolvedPublicRoot, 'scripts/extensions/third-party');
    const staticServe = express.static(resolvedPublicRoot, {});

    return function protectedPublicStaticMiddleware(req, res, next) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }

        let decodedPath;
        try {
            decodedPath = decodeURIComponent(req.path);
        } catch {
            return res.sendStatus(400);
        }
        if (decodedPath.includes('\0')) {
            return res.sendStatus(400);
        }

        const normalized = path.posix.normalize('/' + decodedPath.replace(/\\/g, '/'));
        const candidate = path.resolve(resolvedPublicRoot, '.' + normalized);

        if (isPathEqualOrInside(defaultGlobalExtensionsRoot, candidate)) {
            return next();
        }

        const configuredGlobalRoot = getGlobalExtensionsRoot?.();
        if (configuredGlobalRoot) {
            const resolvedConfiguredGlobal = path.resolve(configuredGlobalRoot);
            if (isPathEqualOrInside(resolvedPublicRoot, resolvedConfiguredGlobal)
                && isPathEqualOrInside(resolvedConfiguredGlobal, candidate)) {
                return next();
            }
        }

        return staticServe(req, res, next);
    };
}
