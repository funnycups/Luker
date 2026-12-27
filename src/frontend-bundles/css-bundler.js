import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';
import { isExcludedPublicRelativePath, toPosixPath } from './scanner.js';

const DEFAULT_KATEX_DIST_DIR = path.join(serverDirectory, 'node_modules', 'katex', 'dist');
const EXTERNAL_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const HEAD_TOKEN_RE = /<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>|<link\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const HTML_ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const CSS_IDENT_CHAR_RE = /[a-zA-Z0-9_-]/;
const UNQUOTED_URL_NEEDS_QUOTE_RE = /[\s"'()\\]/;

/**
 * Parses attributes from an HTML start tag into a lowercase-keyed map.
 * @param {string} tag
 * @returns {Map<string, { value: string, hasValue: boolean }>}
 */
export function parseHtmlTagAttributes(tag) {
    /** @type {Map<string, { value: string, hasValue: boolean }>} */
    const attrs = new Map();
    const openMatch = /^<[a-zA-Z][a-zA-Z0-9:-]*\b/.exec(tag);
    if (!openMatch) {
        return attrs;
    }
    const inner = tag
        .slice(openMatch[0].length)
        .replace(/\/?>\s*$/, '');
    HTML_ATTR_RE.lastIndex = 0;
    let match;
    while ((match = HTML_ATTR_RE.exec(inner)) !== null) {
        const name = match[1].toLowerCase();
        const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined;
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        attrs.set(name, { value, hasValue });
    }
    return attrs;
}

/**
 * Splits a local HTML asset href into a normalized POSIX relative path and optional
 * `?query#hash` suffix. Returns `null` for external URLs, already-prefixed immutable
 * URLs, or traversal paths.
 * @param {string} rawHref
 * @returns {{ relPath: string, suffix: string } | null}
 */
function parseLocalCssHref(rawHref) {
    const trimmed = String(rawHref ?? '').trim();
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
 * Returns true if a normalized relative CSS path must never be merged into a static bundle.
 * @param {string} relPath
 * @returns {boolean}
 */
function isExcludedCssRelPath(relPath) {
    const lower = relPath.toLowerCase();
    if (lower === 'manifest.json' || lower === 'css/user.css') {
        return true;
    }
    return isExcludedPublicRelativePath(lower);
}

/**
 * Classifies a `<link>` tag inside `<head>` as a mergeable built-in stylesheet,
 * an unmergeable stylesheet (which acts as a CSS cascade barrier), or a non-stylesheet link.
 * @param {string} tag
 * @returns {{
 *   kind: 'mergeable-stylesheet' | 'unmergeable-stylesheet' | 'other',
 *   relPath?: string,
 * }}
 */
function classifyHeadLinkTag(tag) {
    const attrs = parseHtmlTagAttributes(tag);
    const relAttr = attrs.get('rel');
    const relTokens = relAttr?.hasValue
        ? relAttr.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
        : [];
    if (!relTokens.includes('stylesheet')) {
        return { kind: 'other' };
    }
    if (relTokens.length !== 1) {
        return { kind: 'unmergeable-stylesheet' };
    }
    if (attrs.has('id')
        || attrs.has('disabled')
        || attrs.has('crossorigin')
        || attrs.has('integrity')
        || attrs.has('title')) {
        return { kind: 'unmergeable-stylesheet' };
    }
    for (const attrName of attrs.keys()) {
        if (attrName.startsWith('data-')) {
            return { kind: 'unmergeable-stylesheet' };
        }
    }
    const typeAttr = attrs.get('type');
    if (typeAttr?.hasValue) {
        const typeVal = typeAttr.value.trim().toLowerCase();
        if (typeVal && typeVal !== 'text/css') {
            return { kind: 'unmergeable-stylesheet' };
        }
    }
    const mediaAttr = attrs.get('media');
    if (mediaAttr?.hasValue) {
        const mediaVal = mediaAttr.value.trim().toLowerCase();
        if (mediaVal && mediaVal !== 'all' && mediaVal !== 'screen') {
            return { kind: 'unmergeable-stylesheet' };
        }
    }
    const hrefAttr = attrs.get('href');
    if (!hrefAttr?.hasValue) {
        return { kind: 'unmergeable-stylesheet' };
    }
    const parsed = parseLocalCssHref(hrefAttr.value);
    if (!parsed || parsed.suffix !== '' || isExcludedCssRelPath(parsed.relPath)) {
        return { kind: 'unmergeable-stylesheet' };
    }
    return {
        kind: 'mergeable-stylesheet',
        relPath: parsed.relPath,
    };
}

/**
 * Computes line-aligned removal bounds around a standalone tag on its own line so
 * removing collapsed `<link>` tags does not leave blank lines behind.
 * @param {string} html
 * @param {number} start
 * @param {number} end
 * @returns {{ lineStart: number, lineEnd: number, indent: string }}
 */
function computeLineBounds(html, start, end) {
    let lineStart = start;
    while (lineStart > 0 && (html[lineStart - 1] === ' ' || html[lineStart - 1] === '\t')) {
        lineStart -= 1;
    }
    const atLineStart = lineStart === 0 || html[lineStart - 1] === '\n' || html[lineStart - 1] === '\r';
    const indent = html.slice(lineStart, start);

    let lineEnd = end;
    while (lineEnd < html.length && (html[lineEnd] === ' ' || html[lineEnd] === '\t')) {
        lineEnd += 1;
    }
    let atLineEnd = false;
    if (html[lineEnd] === '\r' && html[lineEnd + 1] === '\n') {
        lineEnd += 2;
        atLineEnd = true;
    } else if (html[lineEnd] === '\n') {
        lineEnd += 1;
        atLineEnd = true;
    } else if (lineEnd === html.length) {
        atLineEnd = true;
    }

    if (atLineStart && atLineEnd) {
        return { lineStart, lineEnd, indent };
    }
    return { lineStart: start, lineEnd: end, indent: '' };
}

/**
 * Generates deterministic bundle base names for contiguous stylesheet groups.
 * @param {number} index
 * @returns {string}
 */
function getStyleGroupName(index) {
    if (index === 0) return 'app.styles';
    if (index === 1) return 'app.styles-post';
    return `app.styles-part${index + 1}`;
}

/**
 * Scans `<head>` HTML (ignoring HTML comments and inline script/style contents) and partitions
 * mergeable built-in `<link rel="stylesheet">` tags into contiguous groups separated by
 * cascade barriers (`<style>`, `<script>`, and unmergeable stylesheets such as `css/user.css`
 * or `#theme-overrides-style`). Non-stylesheet `<link>` tags (icons, manifest, preload) do
 * not participate in the CSS cascade and do not split groups.
 * @param {string} headHtml
 * @returns {Array<{
 *   name: string,
 *   sources: string[],
 *   spans: Array<{ start: number, end: number, lineStart: number, lineEnd: number, indent: string, relPath: string }>,
 * }>}
 */
export function extractHeadStylesheetGroups(headHtml) {
    /** @type {Array<{ sources: string[], spans: Array<{ start: number, end: number, lineStart: number, lineEnd: number, indent: string, relPath: string }> }>} */
    const rawGroups = [];
    /** @type {{ sources: string[], spans: Array<{ start: number, end: number, lineStart: number, lineEnd: number, indent: string, relPath: string }> } | null} */
    let current = null;

    const flush = () => {
        if (current && current.sources.length > 0) {
            rawGroups.push(current);
        }
        current = null;
    };

    HEAD_TOKEN_RE.lastIndex = 0;
    let match;
    while ((match = HEAD_TOKEN_RE.exec(headHtml)) !== null) {
        const token = match[0];
        if (token.startsWith('<!--')) {
            continue;
        }
        const lowerStart = token.slice(0, 7).toLowerCase();
        if (lowerStart.startsWith('<script') || lowerStart.startsWith('<style')) {
            flush();
            continue;
        }
        const classified = classifyHeadLinkTag(token);
        if (classified.kind === 'unmergeable-stylesheet') {
            flush();
            continue;
        }
        if (classified.kind === 'mergeable-stylesheet' && classified.relPath) {
            if (!current) {
                current = { sources: [], spans: [] };
            }
            const start = match.index;
            const end = start + token.length;
            const { lineStart, lineEnd, indent } = computeLineBounds(headHtml, start, end);
            current.sources.push(classified.relPath);
            current.spans.push({
                start,
                end,
                lineStart,
                lineEnd,
                indent,
                relPath: classified.relPath,
            });
        }
    }
    flush();

    return rawGroups.map((group, index) => ({
        name: getStyleGroupName(index),
        sources: group.sources,
        spans: group.spans,
    }));
}

/**
 * Resolves a CSS source path against `publicDir` or (for `/lib/katex/...` assets mounted by
 * `mountKatexAssets`) against `katexDistDir`. Throws if the file does not exist or escapes root.
 * @param {string} relPath
 * @param {{ realPublicDir: string, realKatexDir: string | null }} options
 * @returns {{ absPath: string, relPath: string, urlRewriteMode: 'versioned' | 'root-relative' }}
 */
function resolveCssSourceFile(relPath, { realPublicDir, realKatexDir }) {
    const publicPrefix = realPublicDir.endsWith(path.sep) ? realPublicDir : `${realPublicDir}${path.sep}`;
    const candidate = path.resolve(realPublicDir, relPath);
    if (candidate.startsWith(publicPrefix) && fs.existsSync(candidate)) {
        const realCandidate = fs.realpathSync(candidate);
        if (!realCandidate.startsWith(publicPrefix)) {
            throw new Error(`CSS source "${relPath}" resolves outside public directory.`);
        }
        if (!fs.statSync(realCandidate).isFile()) {
            throw new Error(`CSS source "${relPath}" is not a regular file.`);
        }
        return {
            absPath: realCandidate,
            relPath,
            urlRewriteMode: 'versioned',
        };
    }

    if (realKatexDir && relPath.startsWith('lib/katex/')) {
        const katexSubPath = relPath.slice('lib/katex/'.length);
        const katexPrefix = realKatexDir.endsWith(path.sep) ? realKatexDir : `${realKatexDir}${path.sep}`;
        const katexCandidate = path.resolve(realKatexDir, katexSubPath);
        if (katexCandidate.startsWith(katexPrefix) && fs.existsSync(katexCandidate)) {
            const realKatexCandidate = fs.realpathSync(katexCandidate);
            if (!realKatexCandidate.startsWith(katexPrefix)) {
                throw new Error(`KaTeX CSS source "${relPath}" resolves outside katex dist directory.`);
            }
            if (!fs.statSync(realKatexCandidate).isFile()) {
                throw new Error(`KaTeX CSS source "${relPath}" is not a regular file.`);
            }
            return {
                absPath: realKatexCandidate,
                relPath,
                urlRewriteMode: 'root-relative',
            };
        }
    }

    throw new Error(`Missing CSS source file referenced during bundling: ${relPath}`);
}

/**
 * Rewrites a CSS `url(...)` target relative to `sourceRelPath` into an absolute URL
 * (`/_v/<staticTreeHash>/<resolved>` for `public/` files or `/<resolved>` for virtual
 * mounts like `/lib/katex/`). Returns `null` when the target should stay untouched.
 * @param {string} rawUrl
 * @param {{ sourceRelPath: string, staticTreeHash: string, urlRewriteMode: 'versioned' | 'root-relative' }} options
 * @returns {string | null}
 */
export function rewriteCssUrlTarget(rawUrl, { sourceRelPath, staticTreeHash, urlRewriteMode = 'versioned' }) {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) {
        return null;
    }
    if (EXTERNAL_URL_RE.test(trimmed) || trimmed.startsWith('/')) {
        return null;
    }

    const queryIdx = trimmed.indexOf('?');
    const hashIdx = trimmed.indexOf('#');
    let splitIdx = trimmed.length;
    if (queryIdx !== -1 && queryIdx < splitIdx) splitIdx = queryIdx;
    if (hashIdx !== -1 && hashIdx < splitIdx) splitIdx = hashIdx;

    const pathPart = trimmed.slice(0, splitIdx);
    const suffix = trimmed.slice(splitIdx);
    if (!pathPart) {
        return null;
    }

    const sourceDir = path.posix.dirname(sourceRelPath);
    const joined = sourceDir === '.' ? pathPart : `${sourceDir}/${pathPart}`;
    const normalized = path.posix.normalize(joined).replace(/^\/+/, '');
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
        throw new Error(`CSS url("${rawUrl}") in "${sourceRelPath}" escapes the static root directory.`);
    }

    if (urlRewriteMode === 'root-relative') {
        return `/${normalized}${suffix}`;
    }
    return `/_v/${staticTreeHash}/${normalized}${suffix}`;
}

/**
 * Scans a quoted CSS string starting at `startIndex` (which must point to `"` or `'`).
 * Returns the index immediately after the closing quote (or `source.length` if unterminated).
 * @param {string} source
 * @param {number} startIndex
 * @returns {{ endIndex: number, rawInner: string, closed: boolean }}
 */
function scanCssString(source, startIndex) {
    const quote = source[startIndex];
    let i = startIndex + 1;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') {
            if (source[i + 1] === '\r' && source[i + 2] === '\n') {
                i += 3;
            } else {
                i += 2;
            }
            continue;
        }
        if (ch === quote) {
            return {
                endIndex: i + 1,
                rawInner: source.slice(startIndex + 1, i),
                closed: true,
            };
        }
        i += 1;
    }
    return {
        endIndex: source.length,
        rawInner: source.slice(startIndex + 1),
        closed: false,
    };
}

/**
 * Skips CSS whitespace and block comments starting at `index`.
 * @param {string} source
 * @param {number} index
 * @returns {number}
 */
function skipCssWsAndComments(source, index) {
    let i = index;
    while (i < source.length) {
        const ch = source[i];
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
            i += 1;
            continue;
        }
        if (ch === '/' && source[i + 1] === '*') {
            const closeIdx = source.indexOf('*/', i + 2);
            i = closeIdx === -1 ? source.length : closeIdx + 2;
            continue;
        }
        break;
    }
    return i;
}

/**
 * Scans a `url(...)` token starting at `startIndex` (pointing at `u`/`U`).
 * Handles single-quoted, double-quoted, and unquoted forms with backslash escapes.
 * @param {string} source
 * @param {number} startIndex
 * @returns {{ endIndex: number, quote: '"' | "'" | '', rawValue: string } | null}
 */
function scanCssUrlToken(source, startIndex) {
    let i = startIndex + 4;
    while (i < source.length && /\s/.test(source[i])) {
        i += 1;
    }
    if (i >= source.length) {
        return null;
    }

    const first = source[i];
    if (first === '"' || first === '\'') {
        const str = scanCssString(source, i);
        if (!str.closed) {
            return null;
        }
        let closeIdx = str.endIndex;
        while (closeIdx < source.length && /\s/.test(source[closeIdx])) {
            closeIdx += 1;
        }
        if (source[closeIdx] !== ')') {
            return null;
        }
        return {
            endIndex: closeIdx + 1,
            quote: first,
            rawValue: str.rawInner,
        };
    }

    const valueStart = i;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') {
            i += 2;
            continue;
        }
        if (ch === ')') {
            return {
                endIndex: i + 1,
                quote: '',
                rawValue: source.slice(valueStart, i).trim(),
            };
        }
        i += 1;
    }
    return null;
}

/**
 * Scans an at-rule statement from `startIndex` up to its terminating `;`, respecting
 * nested quotes, block comments, and parentheses. Returns `null` if unterminated.
 * @param {string} source
 * @param {number} startIndex
 * @returns {{ endIndex: number, rawRule: string } | null}
 */
function scanAtRuleStatement(source, startIndex) {
    let i = startIndex;
    let parenDepth = 0;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '/' && source[i + 1] === '*') {
            const closeIdx = source.indexOf('*/', i + 2);
            i = closeIdx === -1 ? source.length : closeIdx + 2;
            continue;
        }
        if (ch === '"' || ch === '\'') {
            const str = scanCssString(source, i);
            i = str.endIndex;
            continue;
        }
        if (ch === '(') {
            parenDepth += 1;
            i += 1;
            continue;
        }
        if (ch === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
            i += 1;
            continue;
        }
        if (ch === ';' && parenDepth === 0) {
            return {
                endIndex: i + 1,
                rawRule: source.slice(startIndex, i + 1),
            };
        }
        if (ch === '{' && parenDepth === 0) {
            return null;
        }
        i += 1;
    }
    return null;
}

/**
 * Parses an `@import ...;` statement into its target specifier and any trailing media/layer/supports condition.
 * @param {string} rawRule
 * @param {string} sourceRelPath
 * @returns {{ target: string, condition: string }}
 */
function parseImportRule(rawRule, sourceRelPath) {
    const body = rawRule.slice('@import'.length, -1);
    let pos = skipCssWsAndComments(body, 0);
    if (pos >= body.length) {
        throw new Error(`Invalid CSS @import rule in "${sourceRelPath}": ${rawRule}`);
    }

    let target = '';
    if (body[pos] === '"' || body[pos] === '\'') {
        const str = scanCssString(body, pos);
        if (!str.closed) {
            throw new Error(`Unterminated string in CSS @import rule in "${sourceRelPath}": ${rawRule}`);
        }
        target = str.rawInner.trim();
        pos = str.endIndex;
    } else if (body.slice(pos, pos + 4).toLowerCase() === 'url(') {
        const urlToken = scanCssUrlToken(body, pos);
        if (!urlToken) {
            throw new Error(`Invalid url() in CSS @import rule in "${sourceRelPath}": ${rawRule}`);
        }
        target = urlToken.rawValue.trim();
        pos = urlToken.endIndex;
    } else {
        throw new Error(`Unsupported CSS @import syntax in "${sourceRelPath}": ${rawRule}`);
    }

    const trailingPos = skipCssWsAndComments(body, pos);
    const remaining = body.slice(trailingPos).replace(/\/\*[\s\S]*?\*\//g, '').trim();
    return {
        target,
        condition: remaining,
    };
}

/**
 * Resolves a local `@import` target against `sourceRelPath` into a normalized POSIX relative path.
 * @param {string} target
 * @param {string} sourceRelPath
 * @returns {string}
 */
function resolveLocalImportRelPath(target, sourceRelPath) {
    if (!target || EXTERNAL_URL_RE.test(target)) {
        throw new Error(`Unsupported external CSS @import "${target}" in "${sourceRelPath}".`);
    }
    if (target.includes('?') || target.includes('#')) {
        throw new Error(`Unsupported query/hash in local CSS @import "${target}" in "${sourceRelPath}".`);
    }
    if (target.includes('\\') || target.includes('\0')) {
        throw new Error(`Invalid CSS @import path "${target}" in "${sourceRelPath}".`);
    }
    let normalized;
    if (target.startsWith('/')) {
        normalized = path.posix.normalize(target.slice(1)).replace(/^\/+/, '');
    } else {
        const sourceDir = path.posix.dirname(sourceRelPath);
        const joined = sourceDir === '.' ? target : `${sourceDir}/${target}`;
        normalized = path.posix.normalize(joined).replace(/^\/+/, '');
    }
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
        throw new Error(`CSS @import "${target}" in "${sourceRelPath}" escapes the static root directory.`);
    }
    return normalized;
}

/**
 * Parses and transforms a single CSS source string:
 * - Strips `@charset "UTF-8";` declarations (and throws on non-UTF-8 charsets).
 * - Resolves and inlines top-level local unconditional `@import` statements via `resolveImport`.
 * - Rewrites relative `url(...)` references while skipping comments, strings, `data:`, `http(s):`,
 *   `//`, `#`, and root-relative `/...` URLs.
 * @param {string} rawSource
 * @param {{
 *   sourceRelPath: string,
 *   staticTreeHash: string,
 *   urlRewriteMode?: 'versioned' | 'root-relative',
 *   resolveImport: (targetRelPath: string) => string,
 * }} options
 * @returns {string}
 */
export function transformCssSource(rawSource, {
    sourceRelPath,
    staticTreeHash,
    urlRewriteMode = 'versioned',
    resolveImport,
}) {
    const source = rawSource.startsWith('\uFEFF') ? rawSource.slice(1) : rawSource;
    const len = source.length;
    /** @type {string[]} */
    const out = [];
    let chunkStart = 0;
    let i = 0;
    let braceDepth = 0;
    let hasSeenNonImportRule = false;

    while (i < len) {
        const ch = source[i];

        if (ch === '/' && source[i + 1] === '*') {
            const closeIdx = source.indexOf('*/', i + 2);
            i = closeIdx === -1 ? len : closeIdx + 2;
            continue;
        }

        if (ch === '"' || ch === '\'') {
            hasSeenNonImportRule = true;
            const str = scanCssString(source, i);
            i = str.endIndex;
            continue;
        }

        if (ch === '{') {
            hasSeenNonImportRule = true;
            braceDepth += 1;
            i += 1;
            continue;
        }

        if (ch === '}') {
            hasSeenNonImportRule = true;
            braceDepth = Math.max(0, braceDepth - 1);
            i += 1;
            continue;
        }

        if (ch === '@' && braceDepth === 0) {
            const afterCharset = source[i + 8];
            if (source.slice(i, i + 8).toLowerCase() === '@charset'
                && (afterCharset === ' ' || afterCharset === '\t' || afterCharset === '\n'
                    || afterCharset === '\r' || afterCharset === '"' || afterCharset === '\'')) {
                const stmt = scanAtRuleStatement(source, i);
                if (!stmt) {
                    throw new Error(`Unterminated CSS @charset rule in "${sourceRelPath}".`);
                }
                const charsetMatch = /^@charset\s+(["'])([^"']+)\1\s*;$/i.exec(stmt.rawRule.trim());
                if (!charsetMatch || charsetMatch[2].trim().toLowerCase() !== 'utf-8') {
                    throw new Error(`Unsupported CSS @charset rule in "${sourceRelPath}": ${stmt.rawRule}`);
                }
                out.push(source.slice(chunkStart, i));
                i = stmt.endIndex;
                if (source[i] === '\r' && source[i + 1] === '\n') {
                    i += 2;
                } else if (source[i] === '\n') {
                    i += 1;
                }
                chunkStart = i;
                continue;
            }

            const afterImport = source[i + 7];
            if (source.slice(i, i + 7).toLowerCase() === '@import'
                && (afterImport === ' ' || afterImport === '\t' || afterImport === '\n'
                    || afterImport === '\r' || afterImport === '"' || afterImport === '\'' || afterImport === '(')) {
                if (hasSeenNonImportRule) {
                    throw new Error(`CSS @import in "${sourceRelPath}" appears after style rules and cannot be bundled safely.`);
                }
                const stmt = scanAtRuleStatement(source, i);
                if (!stmt) {
                    throw new Error(`Unterminated CSS @import rule in "${sourceRelPath}".`);
                }
                const { target, condition } = parseImportRule(stmt.rawRule, sourceRelPath);
                if (condition) {
                    throw new Error(`Unsupported conditional CSS @import in "${sourceRelPath}": ${stmt.rawRule}`);
                }
                const importRelPath = resolveLocalImportRelPath(target, sourceRelPath);
                const inlined = resolveImport(importRelPath);
                out.push(source.slice(chunkStart, i));
                out.push(inlined);
                if (inlined.length > 0 && !inlined.endsWith('\n')) {
                    out.push('\n');
                }
                i = stmt.endIndex;
                if (source[i] === '\r' && source[i + 1] === '\n') {
                    i += 2;
                } else if (source[i] === '\n') {
                    i += 1;
                }
                chunkStart = i;
                continue;
            }
        }

        if ((ch === 'u' || ch === 'U')
            && source.slice(i, i + 4).toLowerCase() === 'url('
            && (i === 0 || !CSS_IDENT_CHAR_RE.test(source[i - 1]))) {
            hasSeenNonImportRule = true;
            const token = scanCssUrlToken(source, i);
            if (token) {
                const rewritten = rewriteCssUrlTarget(token.rawValue, {
                    sourceRelPath,
                    staticTreeHash,
                    urlRewriteMode,
                });
                if (rewritten !== null) {
                    out.push(source.slice(chunkStart, i));
                    if (token.quote) {
                        out.push(`url(${token.quote}${rewritten}${token.quote})`);
                    } else if (UNQUOTED_URL_NEEDS_QUOTE_RE.test(rewritten)) {
                        out.push(`url("${rewritten}")`);
                    } else {
                        out.push(`url(${rewritten})`);
                    }
                    i = token.endIndex;
                    chunkStart = i;
                    continue;
                }
                i = token.endIndex;
                continue;
            }
            i += 4;
            continue;
        }

        if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r' && ch !== '\f') {
            hasSeenNonImportRule = true;
        }
        i += 1;
    }

    if (chunkStart < len) {
        out.push(source.slice(chunkStart));
    }
    return out.join('');
}

/**
 * Reads, recursively expands local `@import` rules, strips duplicate `@charset`, and
 * rewrites relative `url(...)` paths for a CSS file rooted at `publicDir` / `katexDistDir`.
 * @param {string} relPath
 * @param {{ realPublicDir: string, realKatexDir: string | null, staticTreeHash: string }} options
 * @param {string[]} [importStack]
 * @param {string[]} [includedFiles]
 * @returns {{ css: string, sourceBytes: number, includedFiles: string[] }}
 */
function loadAndTransformCssFile(relPath, options, importStack = [], includedFiles = []) {
    if (importStack.includes(relPath)) {
        throw new Error(`Circular CSS @import detected: ${[...importStack, relPath].join(' -> ')}`);
    }
    const resolved = resolveCssSourceFile(relPath, options);
    const rawContent = fs.readFileSync(resolved.absPath, 'utf8');
    let sourceBytes = Buffer.byteLength(rawContent, 'utf8');
    includedFiles.push(relPath);

    const nextStack = [...importStack, relPath];
    const css = transformCssSource(rawContent, {
        sourceRelPath: toPosixPath(relPath),
        staticTreeHash: options.staticTreeHash,
        urlRewriteMode: resolved.urlRewriteMode,
        resolveImport: (targetRelPath) => {
            const nested = loadAndTransformCssFile(targetRelPath, options, nextStack, includedFiles);
            sourceBytes += nested.sourceBytes;
            return nested.css;
        },
    });

    return { css, sourceBytes, includedFiles };
}

/**
 * Bundles contiguous built-in static `<link rel="stylesheet">` groups discovered in
 * `public/index.html` into content-hashed immutable `.css` files under `outputDir`.
 * @param {object} options
 * @param {string} options.publicDir
 * @param {string} options.outputDir
 * @param {string} options.staticTreeHash
 * @param {string | null} [options.katexDistDir]
 * @returns {{
 *   styles: Array<{ name: string, url: string, sources: string[] }>,
 *   emittedFiles: string[],
 *   stats: {
 *     groupCount: number,
 *     mergedLinkCount: number,
 *     inlinedFileCount: number,
 *     totalSourceBytes: number,
 *     totalOutputBytes: number,
 *   },
 * }}
 */
export function buildCssBundles({
    publicDir,
    outputDir,
    staticTreeHash,
    katexDistDir = DEFAULT_KATEX_DIST_DIR,
}) {
    const resolvedPublicDir = path.resolve(publicDir);
    const resolvedOutputDir = path.resolve(outputDir);
    const indexPath = path.join(resolvedPublicDir, 'index.html');

    if (!fs.existsSync(indexPath) || !fs.statSync(indexPath).isFile()) {
        return {
            styles: [],
            emittedFiles: [],
            stats: {
                groupCount: 0,
                mergedLinkCount: 0,
                inlinedFileCount: 0,
                totalSourceBytes: 0,
                totalOutputBytes: 0,
            },
        };
    }

    const rawHtml = fs.readFileSync(indexPath, 'utf8');
    const headCloseMatch = /<\/head>/i.exec(rawHtml);
    if (!headCloseMatch) {
        throw new Error(`${indexPath} is missing a closing </head> tag.`);
    }

    const headHtml = rawHtml.slice(0, headCloseMatch.index);
    const groups = extractHeadStylesheetGroups(headHtml);
    fs.mkdirSync(resolvedOutputDir, { recursive: true });
    const realPublicDir = fs.realpathSync(resolvedPublicDir);
    const realKatexDir = (katexDistDir && fs.existsSync(katexDistDir))
        ? fs.realpathSync(katexDistDir)
        : null;

    /** @type {Array<{ name: string, url: string, sources: string[] }>} */
    const styles = [];
    /** @type {string[]} */
    const emittedFiles = [];
    let mergedLinkCount = 0;
    let inlinedFileCount = 0;
    let totalSourceBytes = 0;
    let totalOutputBytes = 0;

    for (const group of groups) {
        const parts = ['@charset "UTF-8";'];
        for (const relPath of group.sources) {
            const loaded = loadAndTransformCssFile(relPath, {
                realPublicDir,
                realKatexDir,
                staticTreeHash,
            });
            parts.push(loaded.css);
            mergedLinkCount += 1;
            inlinedFileCount += loaded.includedFiles.length;
            totalSourceBytes += loaded.sourceBytes;
        }
        const combined = `${parts.join('\n')}\n`;
        const hash = crypto.createHash('sha256').update(combined, 'utf8').digest('hex').slice(0, 12);
        const fileName = `${group.name}.${hash}.css`;
        fs.writeFileSync(path.join(resolvedOutputDir, fileName), combined, 'utf8');
        totalOutputBytes += Buffer.byteLength(combined, 'utf8');

        styles.push({
            name: group.name,
            url: `/_assets/${fileName}`,
            sources: [...group.sources],
        });
        emittedFiles.push(fileName);
    }

    return {
        styles,
        emittedFiles,
        stats: {
            groupCount: styles.length,
            mergedLinkCount,
            inlinedFileCount,
            totalSourceBytes,
            totalOutputBytes,
        },
    };
}
