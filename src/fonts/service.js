import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

import rawFetch from 'node-fetch';
import writeFileAtomic from 'write-file-atomic';

import { USER_DIRECTORY_TEMPLATE } from '../constants.js';
import { getUntrustedRequestAgent } from '../private-request-filter.js';
import { assertWritable } from '../storage/read-only-mode.js';
import { resolveOwnerDirectories, withOptionalSyncGate } from '../trash/service.js';
import { guardAbortedFetch } from '../util/node-fetch.js';
import { isPathUnderParent } from '../util.js';
import {
    ALLOWED_FONT_EXTENSIONS,
    MAX_FONT_CSS_BYTES,
    MAX_FONT_REDIRECTS,
    detectFontBinaryFormat,
    extensionToCssFormat,
    extractAllowedFontExtension,
    parseSanitizedFontFaces,
    validateRemoteFontUrl,
} from './css-sanitizer.js';
import {
    FontImportError,
    FontNotFoundError,
    FontValidationError,
} from './errors.js';

const fetch = guardAbortedFetch(rawFetch);

const SAFE_FONT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const FONT_MIME_RE = /^(?:font\/|application\/(?:font-|x-font-))/i;
// Chromium-compatible User-Agent so webfont providers return modern woff2 unicode-range CSS instead of legacy TTF fallbacks.
const FONT_FETCH_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Magic-byte header probe size: 64 bytes is sufficient for every font signature (4 bytes) plus container header.
const PROBE_HEADER_BYTES = 64;

function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeFontId(id) {
    return typeof id === 'string' && SAFE_FONT_ID_RE.test(id);
}

function assertSafeFontId(id) {
    if (!isSafeFontId(id)) {
        throw new FontValidationError('Invalid font ID.', { code: 'invalid_font_id' });
    }
    return id;
}

function generateFontId() {
    return `f_${crypto.randomBytes(6).toString('hex')}`;
}

function sanitizeDisplayName(raw, fallback = '') {
    if (typeof raw === 'string') {
        const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleaned) return cleaned;
    }
    if (typeof fallback === 'string') {
        const cleanedFallback = fallback.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
        if (cleanedFallback) return cleanedFallback;
    }
    return '';
}

function deriveNameFromPath(rawPath, fallback = 'Custom Font') {
    if (typeof rawPath !== 'string' || !rawPath) return fallback;
    let decoded = rawPath;
    try {
        decoded = decodeURIComponent(rawPath);
    } catch {
        // Keep raw pathname when percent-decoding fails
    }
    const base = path.basename(decoded);
    const stem = base.replace(/\.[^.]+$/, '');
    return sanitizeDisplayName(stem, fallback);
}

function resolveOwnerAndFontsDir(owner) {
    const rawHandle = owner?.handle ?? owner?.profile?.handle;
    const handle = typeof rawHandle === 'string' ? rawHandle.trim() : '';
    const dirs = resolveOwnerDirectories(owner);
    const fontsDir = dirs?.fonts || (dirs?.root ? path.join(dirs.root, USER_DIRECTORY_TEMPLATE.fonts) : '');
    if (!handle || !fontsDir) {
        throw new FontValidationError('Invalid font owner: missing handle or user directories.', { code: 'invalid_owner' });
    }
    const resolvedDirs = dirs?.fonts ? dirs : { ...dirs, fonts: fontsDir };
    return {
        owner: { handle, directories: resolvedDirs },
        fontsDir: path.resolve(fontsDir),
    };
}

function createAbortError(reason) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    if (reason !== undefined) err.cause = reason;
    return err;
}

function isAbortError(error) {
    const seen = new Set();
    let cursor = error;
    while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
        seen.add(cursor);
        if (cursor.name === 'AbortError' || cursor.code === 'ABORT_ERR' || cursor.type === 'aborted') {
            return true;
        }
        cursor = cursor.cause;
    }
    return false;
}

function discardResponseBody(response) {
    const body = response?.body;
    if (!body) return;
    if (typeof body.cancel === 'function') {
        Promise.resolve(body.cancel()).catch(() => {});
        return;
    }
    if (typeof body.on === 'function') {
        body.on('error', () => {});
    }
    if (typeof body.pause === 'function') {
        body.pause();
    }
    if (typeof body.destroy === 'function') {
        body.destroy();
    }
}

function isPrivateIpBlockError(error) {
    const msg = String(error?.message || '');
    return /private|loopback|link-local|blocked|whitelist/i.test(msg);
}

async function fetchRemoteWithRedirects(rawUrl, { headers = {}, signal, fetchImpl = null } = {}) {
    let current = validateRemoteFontUrl(rawUrl).url;
    const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    const agent = typeof fetchImpl === 'function' ? undefined : getUntrustedRequestAgent();

    for (let hop = 0; hop <= MAX_FONT_REDIRECTS; hop += 1) {
        if (signal?.aborted) {
            throw createAbortError(signal.reason);
        }

        let response;
        try {
            response = await doFetch(current, {
                method: 'GET',
                redirect: 'manual',
                headers: {
                    'User-Agent': FONT_FETCH_USER_AGENT,
                    ...headers,
                },
                ...(agent ? { agent } : {}),
                ...(signal ? { signal } : {}),
            });
        } catch (err) {
            if (signal?.aborted || isAbortError(err)) {
                throw createAbortError(signal?.reason ?? err);
            }
            if (isPrivateIpBlockError(err)) {
                throw new FontImportError(`Blocked remote font request: ${err.message}`, {
                    code: 'private_address_blocked',
                    status: 403,
                });
            }
            throw new FontImportError(`Failed to fetch remote font URL: ${err?.message || String(err)}`, {
                code: 'fetch_failed',
                status: 502,
            });
        }

        if (REDIRECT_STATUS_CODES.has(response.status)) {
            const location = response.headers?.get?.('location');
            discardResponseBody(response);
            if (!location) {
                throw new FontImportError('Remote font URL redirected without a Location header.', {
                    code: 'invalid_redirect',
                    status: 502,
                });
            }
            if (hop >= MAX_FONT_REDIRECTS) {
                throw new FontImportError(`Remote font URL exceeded maximum redirect limit (${MAX_FONT_REDIRECTS}).`, {
                    code: 'too_many_redirects',
                    status: 502,
                });
            }
            let nextUrl;
            try {
                nextUrl = new URL(location, current).toString();
            } catch {
                throw new FontImportError('Remote font URL redirected to an invalid URL.', {
                    code: 'invalid_redirect',
                    status: 502,
                });
            }
            current = validateRemoteFontUrl(nextUrl).url;
            continue;
        }

        return { response, finalUrl: current };
    }

    throw new FontImportError('Remote font URL redirect loop detected.', {
        code: 'too_many_redirects',
        status: 502,
    });
}

async function readProbeHeaderBytes(response, maxBytes, signal) {
    if (signal?.aborted) {
        discardResponseBody(response);
        throw createAbortError(signal.reason);
    }
    const body = response?.body;
    if (!body) {
        if (typeof response?.arrayBuffer === 'function') {
            const buf = Buffer.from(await response.arrayBuffer());
            return buf.subarray(0, maxBytes);
        }
        return Buffer.alloc(0);
    }

    if (typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let collected = 0;
        const onAbort = () => {
            Promise.resolve(reader.cancel()).catch(() => {});
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        try {
            while (collected < maxBytes) {
                const { done, value } = await reader.read();
                if (done) break;
                const buf = Buffer.from(value);
                chunks.push(buf);
                collected += buf.byteLength;
            }
            return Buffer.concat(chunks, collected).subarray(0, maxBytes);
        } finally {
            signal?.removeEventListener?.('abort', onAbort);
            Promise.resolve(reader.cancel()).catch(() => {});
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    }

    if (typeof body.on === 'function') {
        return await new Promise((resolve, reject) => {
            const chunks = [];
            let collected = 0;
            let settled = false;

            const cleanup = () => {
                body.off?.('data', onData);
                body.off?.('end', onEnd);
                body.off?.('error', onError);
                body.off?.('close', onClose);
                signal?.removeEventListener?.('abort', onAbort);
            };

            const finish = (buf) => {
                if (settled) return;
                settled = true;
                cleanup();
                discardResponseBody(response);
                resolve(buf.subarray(0, maxBytes));
            };

            const fail = (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                discardResponseBody(response);
                reject(err);
            };

            const onData = (chunk) => {
                if (settled) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                chunks.push(buf);
                collected += buf.byteLength;
                if (collected >= maxBytes) {
                    finish(Buffer.concat(chunks, collected));
                }
            };

            const onEnd = () => finish(Buffer.concat(chunks, collected));
            const onClose = () => finish(Buffer.concat(chunks, collected));
            const onError = (err) => {
                if (signal?.aborted || isAbortError(err)) {
                    fail(createAbortError(signal?.reason ?? err));
                    return;
                }
                fail(err);
            };
            const onAbort = () => fail(createAbortError(signal?.reason));

            body.on('data', onData);
            body.on('end', onEnd);
            body.on('close', onClose);
            body.on('error', onError);
            signal?.addEventListener?.('abort', onAbort, { once: true });
        });
    }

    return Buffer.alloc(0);
}

async function readTextWithByteLimit(response, maxBytes, signal) {
    if (signal?.aborted) {
        discardResponseBody(response);
        throw createAbortError(signal.reason);
    }

    const rawContentLength = response.headers?.get?.('content-length');
    if (typeof rawContentLength === 'string' && /^\d+$/.test(rawContentLength.trim())) {
        const declared = Number(rawContentLength.trim());
        if (Number.isFinite(declared) && declared > maxBytes) {
            discardResponseBody(response);
            throw new FontImportError(`Remote font stylesheet exceeds the ${maxBytes}-byte size limit.`, {
                code: 'response_too_large',
                status: 413,
            });
        }
    }

    const body = response?.body;
    if (!body) {
        if (typeof response?.text === 'function') {
            const text = await response.text();
            if (Buffer.byteLength(text, 'utf8') > maxBytes) {
                throw new FontImportError(`Remote font stylesheet exceeds the ${maxBytes}-byte size limit.`, {
                    code: 'response_too_large',
                    status: 413,
                });
            }
            return text;
        }
        return '';
    }

    if (typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let totalBytes = 0;
        const onAbort = () => {
            Promise.resolve(reader.cancel()).catch(() => {});
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                const buf = Buffer.from(value);
                totalBytes += buf.byteLength;
                if (totalBytes > maxBytes) {
                    Promise.resolve(reader.cancel()).catch(() => {});
                    throw new FontImportError(`Remote font stylesheet exceeds the ${maxBytes}-byte size limit.`, {
                        code: 'response_too_large',
                        status: 413,
                    });
                }
                chunks.push(buf);
            }
            return Buffer.concat(chunks, totalBytes).toString('utf8');
        } finally {
            signal?.removeEventListener?.('abort', onAbort);
            try { reader.releaseLock(); } catch { /* ignore */ }
        }
    }

    if (typeof body.on === 'function') {
        return await new Promise((resolve, reject) => {
            const chunks = [];
            let totalBytes = 0;
            let settled = false;

            const cleanup = () => {
                body.off?.('data', onData);
                body.off?.('end', onEnd);
                body.off?.('error', onError);
                body.off?.('close', onClose);
                signal?.removeEventListener?.('abort', onAbort);
            };

            const fail = (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                discardResponseBody(response);
                reject(err);
            };

            const onData = (chunk) => {
                if (settled) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                totalBytes += buf.byteLength;
                if (totalBytes > maxBytes) {
                    fail(new FontImportError(`Remote font stylesheet exceeds the ${maxBytes}-byte size limit.`, {
                        code: 'response_too_large',
                        status: 413,
                    }));
                    return;
                }
                chunks.push(buf);
            };

            const onEnd = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
            };

            const onError = (err) => {
                if (signal?.aborted || isAbortError(err)) {
                    fail(createAbortError(signal?.reason ?? err));
                    return;
                }
                fail(err);
            };

            const onClose = () => {
                if (settled) return;
                if (signal?.aborted) {
                    fail(createAbortError(signal.reason));
                    return;
                }
                if (!body.readableEnded) {
                    fail(new FontImportError('Remote font stylesheet stream closed prematurely.', {
                        code: 'stream_closed',
                        status: 502,
                    }));
                }
            };

            const onAbort = () => fail(createAbortError(signal?.reason));

            body.on('data', onData);
            body.on('end', onEnd);
            body.on('error', onError);
            body.on('close', onClose);
            signal?.addEventListener?.('abort', onAbort, { once: true });
        });
    }

    return '';
}

function hydrateManifestEntry(id, manifestPath, fontsDir) {
    let rawText;
    try {
        rawText = fs.readFileSync(manifestPath, 'utf8');
    } catch (err) {
        console.error(`[Fonts] Failed to read font manifest "${manifestPath}":`, err);
        return {
            valid: false,
            id,
            name: id,
            source: 'unknown',
            error: `Failed to read font manifest: ${err?.message || String(err)}`,
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(rawText);
    } catch (err) {
        console.error(`[Fonts] Corrupt font manifest JSON "${manifestPath}":`, err);
        return {
            valid: false,
            id,
            name: id,
            source: 'unknown',
            error: `Font manifest JSON is corrupted: ${err?.message || String(err)}`,
        };
    }

    if (!isPlainObject(parsed) || typeof parsed.source !== 'string') {
        console.error(`[Fonts] Invalid font manifest structure "${manifestPath}"`);
        return {
            valid: false,
            id,
            name: sanitizeDisplayName(parsed?.name, id),
            source: 'unknown',
            error: 'Font manifest is missing required fields.',
        };
    }

    const name = sanitizeDisplayName(parsed.name, id);
    const family = typeof parsed.family === 'string' && /^LukerFont_[a-z0-9_-]+$/.test(parsed.family)
        ? parsed.family
        : `LukerFont_${id}`;
    const createdAt = Number.isFinite(Number(parsed.createdAt)) ? Number(parsed.createdAt) : 0;

    if (parsed.source === 'local') {
        const file = typeof parsed.file === 'string' ? path.basename(parsed.file) : '';
        const ext = extractAllowedFontExtension(file);
        if (!file || !ext) {
            return {
                valid: false,
                id,
                name,
                source: 'local',
                error: 'Local font manifest references an invalid font file name.',
            };
        }
        const binaryPath = path.resolve(fontsDir, file);
        if (!isPathUnderParent(fontsDir, binaryPath) || !fs.existsSync(binaryPath)) {
            console.error(`[Fonts] Missing binary file "${file}" for manifest "${id}"`);
            return {
                valid: false,
                id,
                name,
                source: 'local',
                file,
                format: ext,
                error: `Missing font binary file: ${file}`,
            };
        }
        let sizeBytes = Number.isFinite(Number(parsed.sizeBytes)) ? Number(parsed.sizeBytes) : 0;
        if (sizeBytes <= 0) {
            try {
                sizeBytes = fs.statSync(binaryPath).size;
            } catch {
                sizeBytes = 0;
            }
        }
        return {
            valid: true,
            id,
            name,
            family,
            source: 'local',
            file,
            format: ext,
            cssFormat: extensionToCssFormat(ext),
            url: `/user/fonts/${encodeURIComponent(file)}`,
            sizeBytes,
            createdAt,
        };
    }

    if (parsed.source === 'remote-css' || parsed.source === 'remote-file') {
        const faces = Array.isArray(parsed.faces) ? parsed.faces : [];
        if (faces.length === 0) {
            return {
                valid: false,
                id,
                name,
                source: parsed.source,
                error: 'Online font manifest contains no @font-face entries.',
            };
        }
        return {
            valid: true,
            id,
            name,
            family,
            source: parsed.source,
            sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '',
            originalFamily: typeof parsed.originalFamily === 'string' ? parsed.originalFamily : name,
            faces,
            createdAt,
        };
    }

    return {
        valid: false,
        id,
        name,
        source: 'unknown',
        error: `Unsupported font source type: ${parsed.source}`,
    };
}

/**
 * Lists all custom fonts (valid and invalid/corrupt manifests) in the owner's `user/fonts` directory.
 * @param {{ handle: string, directories?: Record<string, string> }} owner
 * @returns {Promise<Array<Record<string, any>>>}
 */
export async function listFonts(owner) {
    const { fontsDir } = resolveOwnerAndFontsDir(owner);
    if (!fs.existsSync(fontsDir)) {
        return [];
    }

    let entries;
    try {
        entries = await fs.promises.readdir(fontsDir, { withFileTypes: true });
    } catch (err) {
        if (err?.code === 'ENOENT') return [];
        throw err;
    }

    const fonts = [];
    for (const dirent of entries) {
        if (!dirent.isFile() || !dirent.name.endsWith('.json')) {
            continue;
        }
        const id = dirent.name.slice(0, -'.json'.length);
        if (!isSafeFontId(id)) {
            continue;
        }
        const manifestPath = path.join(fontsDir, dirent.name);
        fonts.push(hydrateManifestEntry(id, manifestPath, fontsDir));
    }

    fonts.sort((a, b) => {
        if (a.valid !== b.valid) return a.valid ? -1 : 1;
        return String(a.name || '').localeCompare(String(b.name || ''));
    });

    return fonts;
}

/**
 * Validates and persists an uploaded local font file (`.woff2`, `.woff`, `.ttf`, `.otf`) into `user/fonts`.
 * @param {{ handle: string, directories?: Record<string, string> }} owner
 * @param {{ filePath?: string, buffer?: Buffer, originalName?: string, name?: string }} payload
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function uploadFont(owner, payload, options = {}) {
    assertWritable();
    const { owner: resolvedOwner, fontsDir } = resolveOwnerAndFontsDir(owner);
    const { syncGate = true } = options || {};

    const originalName = String(payload?.originalName || '').trim();
    const ext = extractAllowedFontExtension(originalName);
    if (!ext) {
        throw new FontValidationError(
            `Unsupported font file format. Supported formats: ${ALLOWED_FONT_EXTENSIONS.map(e => `.${e}`).join(', ')}.`,
            { code: 'unsupported_format' },
        );
    }

    let bytes;
    if (Buffer.isBuffer(payload?.buffer)) {
        bytes = payload.buffer;
    } else if (typeof payload?.filePath === 'string' && payload.filePath) {
        bytes = await fs.promises.readFile(payload.filePath);
    } else {
        throw new FontValidationError('Font file upload payload is empty.', { code: 'missing_file' });
    }

    if (!bytes || bytes.byteLength < 4) {
        throw new FontValidationError('Uploaded font file is empty or truncated.', { code: 'invalid_binary' });
    }

    const detectedFormat = detectFontBinaryFormat(bytes);
    if (!detectedFormat) {
        throw new FontValidationError('Uploaded file does not have a valid WOFF2, WOFF, TTF, or OTF font header.', {
            code: 'invalid_binary',
        });
    }
    if (detectedFormat !== ext) {
        throw new FontValidationError(
            `Font file extension (.${ext}) does not match detected binary format (.${detectedFormat}).`,
            { code: 'format_mismatch' },
        );
    }

    const displayName = sanitizeDisplayName(payload?.name, deriveNameFromPath(originalName, 'Custom Font'));
    if (!displayName) {
        throw new FontValidationError('Font display name cannot be empty.', { code: 'invalid_name' });
    }

    const id = generateFontId();
    const file = `${id}.${ext}`;
    const family = `LukerFont_${id}`;
    const manifest = {
        version: 1,
        id,
        name: displayName,
        family,
        source: 'local',
        file,
        format: ext,
        sizeBytes: bytes.byteLength,
        createdAt: Date.now(),
    };

    return await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        await fs.promises.mkdir(fontsDir, { recursive: true });
        const binaryPath = path.join(fontsDir, file);
        const manifestPath = path.join(fontsDir, `${id}.json`);
        await writeFileAtomic(binaryPath, bytes);
        try {
            await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));
        } catch (err) {
            await fs.promises.rm(binaryPath, { force: true }).catch(() => {});
            throw err;
        }
        return hydrateManifestEntry(id, manifestPath, fontsDir);
    }, { categories: ['fonts'] });
}

/**
 * Imports an online font from either a direct font file URL or a CSS stylesheet URL.
 * Enforces SSRF protection via `getUntrustedRequestAgent()` and extracts only whitelisted `@font-face` rules.
 * @param {{ handle: string, directories?: Record<string, string> }} owner
 * @param {{ url: string, name?: string, signal?: AbortSignal }} payload
 * @param {{ syncGate?: boolean, fetchImpl?: Function }} [options]
 * @returns {Promise<{ fonts: Array<Record<string, any>> }>}
 */
export async function importRemoteFont(owner, payload, options = {}) {
    assertWritable();
    const { owner: resolvedOwner, fontsDir } = resolveOwnerAndFontsDir(owner);
    const { syncGate = true, fetchImpl = null } = options || {};

    const { url: validatedUrl, parsed } = validateRemoteFontUrl(payload?.url);
    const customName = typeof payload?.name === 'string' ? sanitizeDisplayName(payload.name) : '';
    const directExt = extractAllowedFontExtension(parsed.pathname);

    let manifestsToWrite = [];

    if (directExt) {
        const { response, finalUrl } = await fetchRemoteWithRedirects(validatedUrl, {
            headers: { Range: `bytes=0-${PROBE_HEADER_BYTES - 1}` },
            signal: payload?.signal,
            fetchImpl,
        });

        if (response.status !== 200 && response.status !== 206) {
            discardResponseBody(response);
            throw new FontImportError(`Remote font URL returned HTTP ${response.status}.`, {
                code: 'upstream_http_error',
                status: 502,
            });
        }

        const headerBytes = await readProbeHeaderBytes(response, PROBE_HEADER_BYTES, payload?.signal);
        const detected = detectFontBinaryFormat(headerBytes);
        if (!detected) {
            throw new FontValidationError('Remote font URL did not return a valid WOFF2, WOFF, TTF, or OTF header.', {
                code: 'invalid_binary',
            });
        }

        const cssFormat = extensionToCssFormat(detected);
        const finalParsed = new URL(finalUrl);
        const displayName = customName || deriveNameFromPath(finalParsed.pathname, 'Online Font');
        const id = generateFontId();
        manifestsToWrite.push({
            version: 1,
            id,
            name: displayName,
            family: `LukerFont_${id}`,
            source: 'remote-file',
            sourceUrl: finalUrl,
            originalFamily: displayName,
            faces: [
                {
                    src: [cssFormat ? { url: finalUrl, format: cssFormat } : { url: finalUrl }],
                    display: 'swap',
                },
            ],
            createdAt: Date.now(),
        });
    } else {
        const { response, finalUrl } = await fetchRemoteWithRedirects(validatedUrl, {
            signal: payload?.signal,
            fetchImpl,
        });

        if (response.status < 200 || response.status >= 300) {
            discardResponseBody(response);
            throw new FontImportError(`Remote font URL returned HTTP ${response.status}.`, {
                code: 'upstream_http_error',
                status: 502,
            });
        }

        const contentType = String(response.headers?.get?.('content-type') || '').trim();
        if (FONT_MIME_RE.test(contentType)) {
            const headerBytes = await readProbeHeaderBytes(response, PROBE_HEADER_BYTES, payload?.signal);
            const detected = detectFontBinaryFormat(headerBytes);
            if (!detected) {
                throw new FontValidationError('Remote font URL did not return a valid WOFF2, WOFF, TTF, or OTF header.', {
                    code: 'invalid_binary',
                });
            }
            const cssFormat = extensionToCssFormat(detected);
            const finalParsed = new URL(finalUrl);
            const displayName = customName || deriveNameFromPath(finalParsed.pathname, 'Online Font');
            const id = generateFontId();
            manifestsToWrite.push({
                version: 1,
                id,
                name: displayName,
                family: `LukerFont_${id}`,
                source: 'remote-file',
                sourceUrl: finalUrl,
                originalFamily: displayName,
                faces: [
                    {
                        src: [cssFormat ? { url: finalUrl, format: cssFormat } : { url: finalUrl }],
                        display: 'swap',
                    },
                ],
                createdAt: Date.now(),
            });
        } else {
            const cssText = await readTextWithByteLimit(response, MAX_FONT_CSS_BYTES, payload?.signal);
            const { families } = parseSanitizedFontFaces(cssText, finalUrl);
            const now = Date.now();
            manifestsToWrite = families.map((entry, idx) => {
                const id = generateFontId();
                const displayName = (families.length === 1 && customName)
                    ? customName
                    : entry.originalFamily;
                return {
                    version: 1,
                    id,
                    name: displayName,
                    family: `LukerFont_${id}`,
                    source: 'remote-css',
                    sourceUrl: finalUrl,
                    originalFamily: entry.originalFamily,
                    faces: entry.faces,
                    createdAt: now + idx,
                };
            });
        }
    }

    return await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        await fs.promises.mkdir(fontsDir, { recursive: true });
        const created = [];
        for (const manifest of manifestsToWrite) {
            const manifestPath = path.join(fontsDir, `${manifest.id}.json`);
            await writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));
            created.push(hydrateManifestEntry(manifest.id, manifestPath, fontsDir));
        }
        return { fonts: created };
    }, { categories: ['fonts'] });
}

/**
 * Updates the display name of an existing valid custom font manifest.
 * @param {{ handle: string, directories?: Record<string, string> }} owner
 * @param {string} id
 * @param {string} name
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function renameFont(owner, id, name, options = {}) {
    assertWritable();
    const safeId = assertSafeFontId(id);
    const { owner: resolvedOwner, fontsDir } = resolveOwnerAndFontsDir(owner);
    const { syncGate = true } = options || {};

    const nextName = sanitizeDisplayName(name);
    if (!nextName) {
        throw new FontValidationError('Font display name cannot be empty.', { code: 'invalid_name' });
    }

    const manifestPath = path.join(fontsDir, `${safeId}.json`);
    if (!fs.existsSync(manifestPath)) {
        throw new FontNotFoundError(`Font "${safeId}" not found.`);
    }

    const current = hydrateManifestEntry(safeId, manifestPath, fontsDir);
    if (!current.valid) {
        throw new FontValidationError(`Cannot rename broken font entry: ${current.error}`, { code: 'corrupt_manifest' });
    }

    return await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        const raw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
        raw.name = nextName;
        await writeFileAtomic(manifestPath, JSON.stringify(raw, null, 2));
        return hydrateManifestEntry(safeId, manifestPath, fontsDir);
    }, { categories: ['fonts'] });
}

/**
 * Deletes a custom font manifest and any companion binary files strictly by validated ID.
 * Works even when the manifest JSON is corrupted or missing its companion file.
 * @param {{ handle: string, directories?: Record<string, string> }} owner
 * @param {string} id
 * @param {{ syncGate?: boolean }} [options]
 * @returns {Promise<{ deleted: true, id: string }>}
 */
export async function deleteFont(owner, id, options = {}) {
    assertWritable();
    const safeId = assertSafeFontId(id);
    const { owner: resolvedOwner, fontsDir } = resolveOwnerAndFontsDir(owner);
    const { syncGate = true } = options || {};

    const manifestPath = path.join(fontsDir, `${safeId}.json`);
    const candidateFiles = new Set();

    if (fs.existsSync(manifestPath)) {
        candidateFiles.add(manifestPath);
        try {
            const parsed = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
            if (typeof parsed?.file === 'string' && parsed.file) {
                const referenced = path.resolve(fontsDir, path.basename(parsed.file));
                if (isPathUnderParent(fontsDir, referenced) && fs.existsSync(referenced)) {
                    candidateFiles.add(referenced);
                }
            }
        } catch {
            // Corrupt JSON: proceed with ID-based companion cleanup
        }
    }

    for (const ext of ALLOWED_FONT_EXTENSIONS) {
        const companionPath = path.join(fontsDir, `${safeId}.${ext}`);
        if (fs.existsSync(companionPath)) {
            candidateFiles.add(companionPath);
        }
    }

    if (candidateFiles.size === 0) {
        throw new FontNotFoundError(`Font "${safeId}" not found.`);
    }

    return await withOptionalSyncGate(resolvedOwner, syncGate, async () => {
        for (const target of candidateFiles) {
            await fs.promises.rm(target, { force: true });
        }
        return { deleted: true, id: safeId };
    }, { categories: ['fonts'] });
}
