import crypto from 'node:crypto';
import {
    extractHeadStylesheetGroups,
    parseHtmlTagAttributes,
} from './css-bundler.js';

const EXTERNAL_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const BODY_BOOT_MODULE_SRCS = Object.freeze([
    'lib/structured-clone/monkey-patch.js',
    'lib/swiped-events.js',
    'lib/eventemitter.js',
    'scripts/luker-toast.js',
    'scripts/i18n.js',
    'scripts/request-inspector.js',
    'init.js',
]);
const BODY_BOOT_MODULE_SET = new Set(BODY_BOOT_MODULE_SRCS);
const MODULE_TYPE_ATTR_RE = /\btype\s*=\s*(?:"module"|'module'|module\b)/i;
const HREF_ATTR_RE = /(\bhref\s*=\s*)(["'])([^"']+)\2/i;
const SRC_ATTR_RE = /(\bsrc\s*=\s*)(["'])([^"']+)\2/i;

/**
 * Serializes JSON safely for embedding inside an inline HTML `<script>` element.
 * Escapes `<`, `>`, `&`, and Unicode line separators so values cannot terminate the tag.
 * @param {unknown} value
 * @returns {string}
 */
function escapeJsonForScript(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/**
 * Escapes a string for safe interpolation inside a double-quoted HTML attribute.
 * @param {string} value
 * @returns {string}
 */
function escapeHtmlAttr(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Splits a relative URL into normalized POSIX pathname and `?search#hash` suffix.
 * Returns `null` for external URLs, already-prefixed immutable URLs, or traversal paths.
 * @param {string} rawUrl
 * @returns {{ relPath: string, suffix: string } | null}
 */
function parseLocalAssetRef(rawUrl) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed || EXTERNAL_URL_RE.test(trimmed)) {
        return null;
    }
    if (trimmed.startsWith('/_v/') || trimmed.startsWith('/_assets/')) {
        return null;
    }
    const queryIdx = trimmed.indexOf('?');
    const hashIdx = trimmed.indexOf('#');
    let splitIdx = trimmed.length;
    if (queryIdx !== -1 && queryIdx < splitIdx) splitIdx = queryIdx;
    if (hashIdx !== -1 && hashIdx < splitIdx) splitIdx = hashIdx;

    const rawPath = trimmed.slice(0, splitIdx).replace(/^(?:\.\/|\/)+/, '');
    const suffix = trimmed.slice(splitIdx);
    if (!rawPath || rawPath.includes('\\') || rawPath.includes('\0')) {
        return null;
    }
    let decoded;
    try {
        decoded = decodeURIComponent(rawPath);
    } catch {
        return null;
    }
    if (decoded.includes('\\') || decoded.includes('\0')) {
        return null;
    }
    const segments = decoded.split('/');
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
        return null;
    }
    return { relPath: rawPath, suffix };
}

/**
 * Returns true if a normalized relative path must stay excluded from immutable `/_v/` rewriting.
 * @param {string} relPath
 * @returns {boolean}
 */
function isExcludedStaticRef(relPath) {
    const lower = relPath.toLowerCase();
    // Keep manifest.json at root so the default PWA scope stays '/' instead of '/_v/<hash>/'.
    if (lower === 'manifest.json' || lower === 'css/user.css') {
        return true;
    }
    if (lower === 'scripts/extensions/third-party' || lower.startsWith('scripts/extensions/third-party/')) {
        return true;
    }
    return false;
}

/**
 * Builds the `<script type="importmap">` `imports` dictionary mapping every facade path
 * to its content-hashed `/_assets/f/<hash>/...` URL and the three legacy vendor URLs
 * to their hashed vendor bundle URLs.
 * @param {object} manifest
 * @returns {Record<string, string>}
 */
function buildImportMapEntries(manifest) {
    /** @type {Record<string, string>} */
    const imports = {};
    for (const [origPath, facadeEntry] of Object.entries(manifest.facades || {})) {
        const normalizedOrig = origPath.startsWith('/') ? origPath : `/${origPath}`;
        imports[normalizedOrig] = `/_assets/f/${facadeEntry.hash}${normalizedOrig}`;
    }
    imports['/lib.core.bundle.js'] = manifest.bundles.libCore;
    imports['/lib.optional.bundle.js'] = manifest.bundles.libOptional;
    imports['/codemirror.bundle.js'] = manifest.bundles.codemirror;
    return imports;
}

/**
 * Replaces contiguous mergeable `<link rel="stylesheet">` groups in `<head>` with the
 * corresponding bundled CSS `<link>` tags from `manifest.bundles.styles` while preserving
 * cascade barriers (`css/user.css`, `#theme-overrides-style`, etc.) and non-stylesheet links.
 * Returns a map from each merged source path to its target style bundle URL for preload rewriting.
 * @param {string} headHtml
 * @param {Array<{ name: string, url: string, sources: string[] }>} styleBundles
 * @returns {{ headHtml: string, sourceToBundleUrl: Map<string, string> }}
 */
function applyBundledStylesToHead(headHtml, styleBundles) {
    if (!Array.isArray(styleBundles)) {
        throw new Error('Bundle manifest bundles.styles must be an array when present.');
    }
    const headGroups = extractHeadStylesheetGroups(headHtml);
    if (headGroups.length !== styleBundles.length) {
        throw new Error(
            `Manifest bundles.styles count (${styleBundles.length}) does not match index.html stylesheet groups (${headGroups.length}).`,
        );
    }

    /** @type {Map<string, string>} */
    const sourceToBundleUrl = new Map();
    /** @type {Array<{ start: number, end: number, replacement: string }>} */
    const edits = [];

    for (let i = 0; i < headGroups.length; i += 1) {
        const group = headGroups[i];
        const bundle = styleBundles[i];
        if (!bundle || typeof bundle.url !== 'string' || !bundle.url.startsWith('/_assets/') || !Array.isArray(bundle.sources)) {
            throw new Error(`Invalid manifest bundles.styles[${i}] entry.`);
        }
        const sameSources = bundle.sources.length === group.sources.length
            && bundle.sources.every((src, idx) => src === group.sources[idx]);
        if (!sameSources) {
            throw new Error(
                `Manifest bundles.styles[${i}] sources do not match index.html stylesheet group "${group.name}".`,
            );
        }
        for (const src of bundle.sources) {
            sourceToBundleUrl.set(src, bundle.url);
        }
        for (let s = 0; s < group.spans.length; s += 1) {
            const span = group.spans[s];
            if (s === 0) {
                const bundledSourcesAttr = escapeHtmlAttr(bundle.sources.join(' '));
                edits.push({
                    start: span.start,
                    end: span.end,
                    replacement: `<link rel="stylesheet" type="text/css" href="${escapeHtmlAttr(bundle.url)}" data-luker-bundled-styles="${bundledSourcesAttr}">`,
                });
            } else {
                edits.push({
                    start: span.lineStart,
                    end: span.lineEnd,
                    replacement: '',
                });
            }
        }
    }

    edits.sort((a, b) => b.start - a.start);
    let updatedHead = headHtml;
    for (const edit of edits) {
        updatedHead = `${updatedHead.slice(0, edit.start)}${edit.replacement}${updatedHead.slice(edit.end)}`;
    }
    return {
        headHtml: updatedHead,
        sourceToBundleUrl,
    };
}

/**
 * Rewrites `public/index.html` for bundled immutable serving:
 * - Injects `<script type="importmap">`, `window.__LUKER_ASSET_BASE__`, `window.__LUKER_EXT_BUNDLES__`,
 *   and `modulepreload` hints for `libCore` and `appCore` before the first module script.
 * - Replaces contiguous built-in static `<link rel="stylesheet">` groups with bundled immutable CSS
 *   entries from `manifest.bundles.styles` (when present) and retargets matching `rel="preload" as="style"`
 *   links to the merged stylesheet bundle.
 * - Rewrites remaining built-in `<link href="...">` and classic `<script src="lib/...">` tags to
 *   `/_v/<staticTreeHash>/...` while keeping `manifest.json`, `css/user.css`, and
 *   `scripts/extensions/third-party/**` unrewritten.
 * - Replaces `<head>` `scripts/favicon-theme.js` with `manifest.bundles.faviconTheme`.
 * - Replaces all 7 body-end boot `<script type="module">` tags with a single `manifest.bundles.appInit` tag.
 * @param {{ rawHtml: string, manifest: object }} options
 * @returns {{ html: string, etag: string }}
 */
export function renderBundledIndexHtml({ rawHtml, manifest }) {
    if (typeof rawHtml !== 'string' || rawHtml.length === 0) {
        throw new Error('renderBundledIndexHtml requires non-empty rawHtml.');
    }
    if (!manifest || typeof manifest !== 'object' || !manifest.staticTreeHash || !manifest.bundles) {
        throw new Error('renderBundledIndexHtml requires a valid frontend bundle manifest.');
    }

    const headCloseMatch = /<\/head>/i.exec(rawHtml);
    if (!headCloseMatch) {
        throw new Error('index.html is missing a closing </head> tag.');
    }

    const assetBase = `/_v/${manifest.staticTreeHash}`;
    let headHtml = rawHtml.slice(0, headCloseMatch.index);
    let bodyHtml = rawHtml.slice(headCloseMatch.index);

    /** @type {Map<string, string>} */
    let sourceToBundleUrl = new Map();
    if (manifest.bundles.styles !== undefined) {
        const applied = applyBundledStylesToHead(headHtml, manifest.bundles.styles);
        headHtml = applied.headHtml;
        sourceToBundleUrl = applied.sourceToBundleUrl;
    }

    // Rewrite remaining built-in <link href="..."> inside <head>, retargeting preloaded styles to
    // their merged bundle and excluding manifest.json, user.css, and third-party assets.
    headHtml = headHtml.replace(/<link\b[^>]*>/gi, (tag) => {
        const hrefMatch = HREF_ATTR_RE.exec(tag);
        if (!hrefMatch) {
            return tag;
        }
        const parsed = parseLocalAssetRef(hrefMatch[3]);
        if (!parsed || isExcludedStaticRef(parsed.relPath)) {
            return tag;
        }
        if (sourceToBundleUrl.size > 0 && parsed.suffix === '') {
            const attrs = parseHtmlTagAttributes(tag);
            const relTokens = attrs.get('rel')?.value?.trim().toLowerCase().split(/\s+/).filter(Boolean) || [];
            const asVal = attrs.get('as')?.value?.trim().toLowerCase() || '';
            if (relTokens.includes('preload') && asVal === 'style') {
                const mergedUrl = sourceToBundleUrl.get(parsed.relPath);
                if (mergedUrl) {
                    return tag.replace(
                        HREF_ATTR_RE,
                        (_match, prefix, quote) => `${prefix}${quote}${escapeHtmlAttr(mergedUrl)}${quote}`,
                    );
                }
            }
        }
        const rewritten = `${assetBase}/${parsed.relPath}${parsed.suffix}`;
        return tag.replace(HREF_ATTR_RE, (_match, prefix, quote) => `${prefix}${quote}${escapeHtmlAttr(rewritten)}${quote}`);
    });

    const extBundles = (manifest.bundles.extensions && typeof manifest.bundles.extensions === 'object' && !Array.isArray(manifest.bundles.extensions))
        ? manifest.bundles.extensions
        : {};
    const headInjection = [
        `<script type="importmap">${escapeJsonForScript({ imports: buildImportMapEntries(manifest) })}</script>`,
        `<script>window.__LUKER_ASSET_BASE__ = ${escapeJsonForScript(assetBase)}; window.__LUKER_EXT_BUNDLES__ = ${escapeJsonForScript(extBundles)};</script>`,
        `<link rel="modulepreload" href="${escapeHtmlAttr(manifest.bundles.libCore)}">`,
        `<link rel="modulepreload" href="${escapeHtmlAttr(manifest.bundles.appCore)}">`,
    ].join('\n    ');

    let faviconReplaced = false;
    headHtml = headHtml.replace(/<script\b([^>]*)>\s*<\/script>/gi, (fullMatch, attrs) => {
        if (!MODULE_TYPE_ATTR_RE.test(attrs)) {
            return fullMatch;
        }
        const srcMatch = SRC_ATTR_RE.exec(attrs);
        if (!srcMatch) {
            return fullMatch;
        }
        const parsed = parseLocalAssetRef(srcMatch[3]);
        if (!parsed || parsed.relPath !== 'scripts/favicon-theme.js') {
            return fullMatch;
        }
        if (!manifest.bundles.faviconTheme) {
            throw new Error('Bundle manifest is missing bundles.faviconTheme required by index.html.');
        }
        faviconReplaced = true;
        return `${headInjection}\n    <script type="module" src="${escapeHtmlAttr(manifest.bundles.faviconTheme)}"></script>`;
    });

    if (!faviconReplaced) {
        throw new Error('index.html is missing required <head> scripts/favicon-theme.js module script.');
    }

    // Rewrite classic <script src="lib/..."> tags in body to /_v/<staticTreeHash>/lib/...
    bodyHtml = bodyHtml.replace(/<script\b([^>]*)>\s*<\/script>/gi, (fullMatch, attrs) => {
        if (MODULE_TYPE_ATTR_RE.test(attrs)) {
            return fullMatch;
        }
        const srcMatch = SRC_ATTR_RE.exec(attrs);
        if (!srcMatch) {
            return fullMatch;
        }
        const parsed = parseLocalAssetRef(srcMatch[3]);
        if (!parsed || !parsed.relPath.toLowerCase().startsWith('lib/')) {
            return fullMatch;
        }
        const rewritten = `${assetBase}/${parsed.relPath}${parsed.suffix}`;
        return fullMatch.replace(SRC_ATTR_RE, (_match, prefix, quote) => `${prefix}${quote}${escapeHtmlAttr(rewritten)}${quote}`);
    });

    // Replace the 7 body-end boot module scripts with the single app.init bundle.
    const foundBootModules = new Set();
    bodyHtml = bodyHtml.replace(/([ \t]*)<script\b([^>]*)>\s*<\/script>([ \t]*\r?\n)?/gi, (fullMatch, indent, attrs, newline = '') => {
        if (!MODULE_TYPE_ATTR_RE.test(attrs)) {
            return fullMatch;
        }
        const srcMatch = SRC_ATTR_RE.exec(attrs);
        if (!srcMatch) {
            return fullMatch;
        }
        const parsed = parseLocalAssetRef(srcMatch[3]);
        if (!parsed || !BODY_BOOT_MODULE_SET.has(parsed.relPath)) {
            return fullMatch;
        }
        foundBootModules.add(parsed.relPath);
        if (parsed.relPath === 'init.js') {
            return `${indent}<script type="module" src="${escapeHtmlAttr(manifest.bundles.appInit)}"></script>${newline}`;
        }
        return '';
    });

    const missingBootModules = BODY_BOOT_MODULE_SRCS.filter(src => !foundBootModules.has(src));
    if (missingBootModules.length > 0) {
        throw new Error(`index.html is missing required boot module script(s): ${missingBootModules.join(', ')}`);
    }

    const html = `${headHtml}${bodyHtml}`;
    const digest = crypto.createHash('sha256').update(html).digest('hex');
    return {
        html,
        etag: `W/"${digest}"`,
    };
}
