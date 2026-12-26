import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOCALES = Object.freeze(['', 'zh-CN', 'zh-TW']);

function escapeHtmlAttr(value) {
    return String(value)
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

function normalizeSegmentPath(route) {
    return String(route ?? '')
        .trim()
        .replace(/^\/+/, '')
        .replace(/\/{2,}/g, '/');
}

/**
 * Resolves a locale prefix and locale-less destination route into a root-relative URL.
 * Directory index routes end with `/` and omit `.html`; file routes always end with `.html`.
 *
 * @param {string} localePrefix Locale prefix (`""`, `"zh-CN"`, or `"zh-TW"`).
 * @param {string} newRoute Locale-less destination route (e.g. `"core/connections"` or `"advanced/orchestrator/"`).
 * @returns {string} Root-relative URL without duplicate slashes.
 */
export function resolveRedirectTarget(localePrefix, newRoute) {
    const cleanLocale = normalizeSegmentPath(localePrefix).replace(/\/+$/, '');
    const cleanRoute = normalizeSegmentPath(newRoute);
    if (!cleanRoute) {
        throw new Error('resolveRedirectTarget: newRoute must be non-empty');
    }

    const isDirectoryIndex = cleanRoute.endsWith('/');
    const routePath = isDirectoryIndex
        ? cleanRoute
        : `${cleanRoute.replace(/\.html$/i, '')}.html`;

    const joined = cleanLocale ? `/${cleanLocale}/${routePath}` : `/${routePath}`;
    return joined.replace(/\/{2,}/g, '/');
}

/**
 * Builds a minimal static HTML redirect page preserving `window.location.search` and `window.location.hash`.
 *
 * @param {string} targetUrl Root-relative destination URL.
 * @returns {string} Full HTML document string.
 */
export function buildRedirectHtml(targetUrl) {
    const normalizedTarget = String(targetUrl ?? '').trim();
    if (!normalizedTarget) {
        throw new Error('buildRedirectHtml: targetUrl must be non-empty');
    }
    const safeAttr = escapeHtmlAttr(normalizedTarget);
    const serializedTarget = JSON.stringify(normalizedTarget).replaceAll('<', '\\u003c');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Redirecting…</title>
<link rel="canonical" href="${safeAttr}">
<meta http-equiv="refresh" content="0; url=${safeAttr}">
<script>(function(){var target=${serializedTarget};window.location.replace(target+window.location.search+window.location.hash);})();</script>
</head>
<body>
<p>Redirecting to <a href="${safeAttr}">${safeAttr}</a>…</p>
</body>
</html>
`;
}

function normalizeRouteStem(route) {
    return normalizeSegmentPath(route)
        .replace(/\/index\.html$/i, '')
        .replace(/\.html$/i, '')
        .replace(/\/+$/, '');
}

/**
 * Emits static HTML redirect files into `outDir` for every entry in `redirectMap` across `locales`.
 * Existing files in `outDir` (including `<route>.html` vs `<route>/index.html` sibling collisions)
 * are never overwritten or shadowed, and self-looping mappings throw immediately.
 *
 * @param {string} outDir VitePress build output directory.
 * @param {Record<string, string>} redirectMap Map of locale-less old route -> locale-less new route.
 * @param {readonly string[]} [locales=DEFAULT_LOCALES] Locale prefixes to emit.
 * @returns {number} Number of redirect HTML files written.
 */
export function emitRedirectFiles(outDir, redirectMap, locales = DEFAULT_LOCALES) {
    let written = 0;

    for (const [oldRoute, newRoute] of Object.entries(redirectMap)) {
        const oldStem = normalizeRouteStem(oldRoute);
        const newStem = normalizeRouteStem(newRoute);
        if (!oldStem) {
            throw new Error('emitRedirectFiles: redirect key must be non-empty');
        }
        if (oldStem === newStem) {
            throw new Error(`emitRedirectFiles: self-looping redirect "${oldRoute}" -> "${newRoute}"`);
        }
    }

    for (const locale of locales) {
        const cleanLocale = normalizeSegmentPath(locale).replace(/\/+$/, '');

        for (const [oldRoute, newRoute] of Object.entries(redirectMap)) {
            const cleanOld = normalizeSegmentPath(oldRoute);
            const oldStem = normalizeRouteStem(cleanOld);

            const fileVariant = path.join(outDir, cleanLocale, `${oldStem}.html`);
            const dirIndexVariant = path.join(outDir, cleanLocale, oldStem, 'index.html');
            const outFile = cleanOld.endsWith('/') ? dirIndexVariant : fileVariant;

            // Never overwrite an existing real page OR emit `<route>.html` next to `<route>/index.html`
            // (static servers like Sirv check `<path>.html` before `<path>/index.html`).
            if (fs.existsSync(fileVariant) || fs.existsSync(dirIndexVariant)) {
                continue;
            }

            const targetUrl = resolveRedirectTarget(cleanLocale, newRoute);
            fs.mkdirSync(path.dirname(outFile), { recursive: true });
            fs.writeFileSync(outFile, buildRedirectHtml(targetUrl), 'utf-8');
            written++;
        }
    }

    return written;
}
