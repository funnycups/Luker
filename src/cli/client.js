// SPDX-License-Identifier: AGPL-3.0-or-later

import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    hasHeader,
    isLoopbackUrl,
    mergeHeaders,
    normalizeBaseUrl,
    normalizeHeadersObject,
} from './config.js';

// downstream-limit(protocol): WHATWG Fetch standard aborts HTTP redirect chains after 20 hops
const FETCH_REDIRECT_LIMIT = 20;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const PROXY_AUTH_HINT = ' If this Luker server is behind an authenticating reverse proxy or login gate, pass the required proxy headers via --header / LUKER_HEADERS.';

function isHtmlResponse(contentType, rawText) {
    if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(String(contentType || ''))) {
        return true;
    }
    const trimmed = String(rawText || '').replace(/^\uFEFF/, '').trimStart();
    return /^(?:<!doctype\s+html\b|<html\b)/i.test(trimmed);
}

function saveHtmlErrorBody(rawText, { status = 0, errorDumpDir = '' } = {}) {
    const text = String(rawText || '');
    if (!text) return null;
    const bytes = Buffer.byteLength(text, 'utf8');
    const dir = errorDumpDir ? path.resolve(errorDumpDir) : path.join(os.tmpdir(), 'luker-cli-errors');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `http-${Number.isInteger(status) ? status : 0}-${stamp}-${crypto.randomBytes(4).toString('hex')}.html`;
    const filePath = path.join(dir, filename);
    try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 });
        try {
            fs.chmodSync(filePath, 0o600);
        } catch {
            // Non-POSIX filesystems may ignore chmod
        }
        return { path: filePath, bytes, saveError: null };
    } catch (err) {
        return { path: null, bytes, saveError: err?.message || String(err) };
    }
}

function formatSavedHtmlNote(saved) {
    if (!saved) return '';
    if (saved.path) {
        return ` (raw HTML saved to ${saved.path}, ${saved.bytes} bytes)`;
    }
    if (saved.saveError) {
        return ` (raw HTML ${saved.bytes} bytes; failed to save to temp dir: ${saved.saveError})`;
    }
    return '';
}

function shellSingleQuote(value) {
    return `'${String(value).replace(/'/g, '\'\\\'\'')}'`;
}

function parseSkillPathMeta(vfsPath) {
    const clean = String(vfsPath || '').replace(/^\/+/, '');
    const parts = clean.split('/');
    // parts[0] === 'skills'
    if (parts[0] !== 'skills' || parts.length < 3) {
        return { scope: 'unknown', skill: parts[parts.length - 2] || '' };
    }
    if (parts[1] === 'extensions' && parts.length >= 4) {
        return { scope: 'extension', extension: parts[2], skill: parts[3] };
    }
    if ((parts[1] === 'global' || parts[1] === 'workbench') && parts.length >= 3) {
        return { scope: parts[1], skill: parts[2] };
    }
    if ((parts[1] === 'character' || parts[1] === 'preset') && parts.length >= 4) {
        return { scope: `${parts[1]}/${parts[2]}`, skill: parts[3] };
    }
    if (parts[1] === 'orch-preset' && parts.length >= 5) {
        return { scope: `${parts[1]}/${parts[2]}/${parts[3]}`, skill: parts[4] };
    }
    return { scope: parts[1], skill: parts[2] };
}

/**
 * Resolve binary image bytes from a Page Bridge `app_capture` response,
 * supporting both Luker's attachment-path protocol (`res.attachment.path`)
 * and inline base64 `res.dataUrl` payloads.
 *
 * @param {ReturnType<typeof createLukerClient>} client
 * @param {any} captureResult
 * @param {{ signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ buffer: Buffer, mimeType: string } | null>}
 */
export async function resolveAppCaptureImage(client, captureResult, { signal = null } = {}) {
    if (!captureResult || typeof captureResult !== 'object') {
        return null;
    }
    const attachmentPath = typeof captureResult?.attachment?.path === 'string'
        ? captureResult.attachment.path.trim()
        : '';
    if (attachmentPath) {
        if (!attachmentPath.startsWith('/') || attachmentPath.startsWith('//')) {
            throw new Error(`Refusing non-local app_capture attachment path: "${attachmentPath}"`);
        }
        const raw = await client.api('GET', attachmentPath, { signal, rawResponse: true });
        const rawMime = typeof captureResult.attachment.mimeType === 'string' && captureResult.attachment.mimeType.trim()
            ? captureResult.attachment.mimeType.trim()
            : String(raw.contentType || 'image/jpeg').split(';')[0].trim();
        return { buffer: raw.buffer, mimeType: rawMime || 'image/jpeg' };
    }
    if (typeof captureResult.dataUrl === 'string') {
        const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(captureResult.dataUrl.trim());
        if (match) {
            return { buffer: Buffer.from(match[2], 'base64'), mimeType: match[1] };
        }
    }
    return null;
}

export class LukerCliHttpError extends Error {
    /**
     * @param {string} message
     * @param {{ status?: number, code?: string, payload?: any, url?: string, rawBodyPath?: string }} [meta]
     */
    constructor(message, { status = 0, code = '', payload = null, url = '', rawBodyPath = '' } = {}) {
        super(message);
        this.name = 'LukerCliHttpError';
        this.status = status;
        this.code = code;
        this.payload = payload;
        this.url = url;
        this.rawBodyPath = rawBodyPath;
    }
}

function extractCookieHeader(headers) {
    if (!headers) return '';
    let setCookies = [];
    if (typeof headers.getSetCookie === 'function') {
        setCookies = headers.getSetCookie();
    } else {
        const single = headers.get('set-cookie');
        if (single) setCookies = [single];
    }
    const pairs = [];
    for (const raw of setCookies) {
        const firstPart = String(raw || '').split(';')[0]?.trim();
        if (firstPart && firstPart.includes('=')) {
            pairs.push(firstPart);
        }
    }
    return pairs.join('; ');
}

function mergeCookieHeader(existingCookie, incomingHeader) {
    const jar = new Map();
    for (const source of [existingCookie, incomingHeader]) {
        if (!source) continue;
        for (const piece of String(source).split(';')) {
            const trimmed = piece.trim();
            const eq = trimmed.indexOf('=');
            if (eq > 0) {
                jar.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
            }
        }
    }
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * Create a shared HTTP client SDK for `luker-cli` and `luker-cli mcp`.
 *
 * Authentication model:
 * - When `token` (`lkr_...`) is supplied, sends `Authorization: Bearer <token>`
 *   (CSRF-exempt on the server, works identically for local/remote/multi-user/BasicAuth).
 * - When `token` is omitted:
 *   - Rejects non-loopback targets immediately with an actionable auth error.
 *   - On loopback single-user servers, performs a standard `GET /csrf-token`
 *     handshake and carries the resulting session cookie + `x-csrf-token`
 *     header without weakening any server-side CSRF protection.
 *
 * @param {{
 *   url: string,
 *   token?: string,
 *   headers?: Record<string, string>,
 *   sessionId?: string,
 *   source?: string,
 *   tabId?: string | null,
 *   fetchFn?: typeof fetch,
 *   onServerVersion?: ((version: string) => void) | null,
 *   errorDumpDir?: string,
 * }} options
 */
export function createLukerClient({
    url,
    token = '',
    headers: initialHeaders = {},
    sessionId = 'luker-cli',
    source = 'cli',
    tabId = null,
    fetchFn = globalThis.fetch,
    onServerVersion = null,
    errorDumpDir = '',
} = {}) {
    const baseUrl = normalizeBaseUrl(url);
    const baseOrigin = new URL(baseUrl).origin;
    const cleanToken = String(token || '').trim();
    const defaultHeaders = normalizeHeadersObject(initialHeaders, 'headers');
    const defaultSessionId = String(sessionId || 'luker-cli').trim();
    const defaultSource = String(source || 'cli').trim();
    const defaultTabId = tabId ? String(tabId).trim() : null;

    if (typeof fetchFn !== 'function') {
        throw new Error('fetch is unavailable in this Node runtime');
    }

    let csrfToken = '';
    let cookieJar = '';
    let observedServerVersion = null;

    function recordServerVersion(res) {
        const headerVal = res?.headers?.get?.('x-luker-version');
        const trimmed = typeof headerVal === 'string' ? headerVal.trim() : '';
        if (!trimmed) return;
        observedServerVersion = trimmed;
        if (typeof onServerVersion === 'function') {
            onServerVersion(trimmed);
        }
    }

    function buildRequestHeaders(extraHeaders = {}, { reserved = null, includeCookieJar = false, omitDefaultHeaders = null } = {}) {
        const omitSet = Array.isArray(omitDefaultHeaders) && omitDefaultHeaders.length > 0
            ? new Set(omitDefaultHeaders.map((k) => String(k).toLowerCase()))
            : null;
        const filteredDefaults = omitSet
            ? Object.fromEntries(Object.entries(defaultHeaders).filter(([k]) => !omitSet.has(k.toLowerCase())))
            : defaultHeaders;
        const normalizedExtra = normalizeHeadersObject(extraHeaders, 'request headers');
        const merged = mergeHeaders(filteredDefaults, normalizedExtra, reserved || {});
        if (includeCookieJar && cookieJar) {
            const existingCookieKey = Object.keys(merged).find((k) => k.toLowerCase() === 'cookie');
            const combined = existingCookieKey
                ? mergeCookieHeader(merged[existingCookieKey], cookieJar)
                : cookieJar;
            if (existingCookieKey && existingCookieKey !== 'Cookie') {
                delete merged[existingCookieKey];
            }
            merged.Cookie = combined;
        }
        return merged;
    }

    function formatSafeRedirectTarget(rawUrl) {
        try {
            const parsed = new URL(rawUrl);
            return `${parsed.origin}${parsed.pathname}`;
        } catch {
            return rawUrl;
        }
    }

    /**
     * Execute an outbound fetch with `redirect: 'manual'` so custom headers
     * are never forwarded to cross-origin redirect targets (WHATWG Fetch only
     * strips `Authorization` and `Cookie` across origins, not custom headers).
     * Same-origin 3xx redirects are followed up to the Fetch standard limit.
     *
     * @param {string} initialUrl
     * @param {{ method?: string, headers?: Record<string, string>, body?: any, signal?: AbortSignal | null }} [init]
     * @param {{ contextLabel?: string, captureCookies?: boolean }} [opts]
     */
    async function fetchSameOrigin(initialUrl, init = {}, { contextLabel = 'request', captureCookies = false } = {}) {
        let currentUrl = initialUrl;
        let currentMethod = String(init.method || 'GET').toUpperCase();
        let currentHeaders = { ...(init.headers || {}) };
        let currentBody = init.body;
        const signal = init.signal ?? null;
        let redirected = false;

        for (let hop = 0; hop <= FETCH_REDIRECT_LIMIT; hop += 1) {
            const res = await fetchFn(currentUrl, {
                method: currentMethod,
                headers: currentHeaders,
                ...(currentBody !== undefined ? { body: currentBody } : {}),
                ...(signal ? { signal } : {}),
                redirect: 'manual',
            });

            if (captureCookies) {
                const newCookie = extractCookieHeader(res.headers);
                if (newCookie) {
                    cookieJar = mergeCookieHeader(cookieJar, newCookie);
                }
            }

            const location = res?.headers?.get?.('location');
            if (REDIRECT_STATUS_CODES.has(res.status) && location) {
                await res.body?.cancel?.().catch(() => {});
                let nextUrl;
                try {
                    nextUrl = new URL(location, currentUrl);
                } catch {
                    throw new LukerCliHttpError(
                        `Invalid redirect Location "${location}" from ${currentUrl} (${contextLabel})`,
                        { status: res.status, code: 'invalid_redirect', url: currentUrl },
                    );
                }

                if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || nextUrl.origin !== baseOrigin) {
                    const safeTarget = formatSafeRedirectTarget(nextUrl.toString());
                    throw new LukerCliHttpError(
                        `Request to ${initialUrl} (${contextLabel}) was redirected cross-origin to ${safeTarget} (HTTP ${res.status}).${PROXY_AUTH_HINT}`,
                        { status: res.status, code: 'proxy_auth_required', url: safeTarget },
                    );
                }

                if (hop === FETCH_REDIRECT_LIMIT) {
                    throw new LukerCliHttpError(
                        `Too many redirects (${FETCH_REDIRECT_LIMIT}) while requesting ${initialUrl} (${contextLabel})`,
                        { status: res.status, code: 'too_many_redirects', url: currentUrl },
                    );
                }

                // Follow Fetch standard method/body rules for 303 and POST 301/302
                if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
                    currentMethod = 'GET';
                    currentBody = undefined;
                    for (const key of Object.keys(currentHeaders)) {
                        const lower = key.toLowerCase();
                        if (lower === 'content-type' || lower === 'content-length') {
                            delete currentHeaders[key];
                        }
                    }
                }
                if (captureCookies && cookieJar) {
                    const existingCookieKey = Object.keys(currentHeaders).find((k) => k.toLowerCase() === 'cookie');
                    const combined = existingCookieKey
                        ? mergeCookieHeader(currentHeaders[existingCookieKey], cookieJar)
                        : cookieJar;
                    if (existingCookieKey && existingCookieKey !== 'Cookie') {
                        delete currentHeaders[existingCookieKey];
                    }
                    currentHeaders.Cookie = combined;
                }
                currentUrl = nextUrl.toString();
                redirected = true;
                continue;
            }

            const effectiveRedirected = redirected || Boolean(res?.redirected);
            const effectiveFinalUrl = redirected
                ? currentUrl
                : (res?.redirected && typeof res?.url === 'string' && res.url ? res.url : currentUrl);

            return {
                res,
                finalUrl: effectiveFinalUrl,
                redirected: effectiveRedirected,
            };
        }
    }

    function detectProxyLoginGate(res, { finalUrl = '', redirected = false } = {}) {
        const wwwAuth = String(res?.headers?.get?.('www-authenticate') || '').trim();
        const contentType = String(res?.headers?.get?.('content-type') || '');
        const isHtml = /text\/html/i.test(contentType);
        const isRedirected = Boolean(redirected || res?.redirected);
        const redirectedUrl = isRedirected
            ? (finalUrl || (typeof res?.url === 'string' ? res.url : ''))
            : '';
        let crossOriginRedirect = false;
        if (redirectedUrl) {
            try {
                crossOriginRedirect = new URL(redirectedUrl).origin !== baseOrigin;
            } catch {
                crossOriginRedirect = false;
            }
        }
        // Luker native BasicAuth emits `Basic realm="Luker"` on non-HTML 401 responses;
        // other non-Bearer Www-Authenticate challenges or HTML responses indicate a proxy gate.
        const isLukerBasicAuth = /^basic\s+realm="Luker"/i.test(wwwAuth) && !isHtml;
        const hasProxyWwwAuth = Boolean(wwwAuth) && !isLukerBasicAuth && (!/^bearer\b/i.test(wwwAuth) || isHtml);
        const redirectedToHtml = isRedirected && isHtml;
        return {
            matched: crossOriginRedirect || hasProxyWwwAuth || redirectedToHtml,
            isHtml,
            hasProxyWwwAuth,
            redirectedUrl,
        };
    }

    function captureHtmlErrorBody(contentType, rawText, status) {
        if (!rawText || !isHtmlResponse(contentType, rawText)) {
            return null;
        }
        return saveHtmlErrorBody(rawText, { status, errorDumpDir });
    }

    function buildProxyHintMessage(res, fullUrl, contextLabel, contentType, redirectMeta = {}, savedHtml = null) {
        const gate = detectProxyLoginGate(res, redirectMeta);
        const redirectPart = gate.redirectedUrl ? `, redirected to ${formatSafeRedirectTarget(gate.redirectedUrl)}` : '';
        const ctPart = contentType || 'non-JSON response';
        const looksLikeProxyGate = gate.matched || gate.isHtml || Boolean(savedHtml);
        const hint = looksLikeProxyGate ? PROXY_AUTH_HINT : '';
        const savedNote = formatSavedHtmlNote(savedHtml);
        return {
            code: looksLikeProxyGate ? 'proxy_auth_required' : 'invalid_json_response',
            message: `Expected JSON from ${fullUrl} (${contextLabel}), but received ${ctPart} (HTTP ${res.status}${redirectPart})${savedNote}.${hint}`,
        };
    }

    async function assertNotProxyLoginGate(res, fullUrl, contextLabel, redirectMeta = {}) {
        const gate = detectProxyLoginGate(res, redirectMeta);
        if (!gate.matched) return;
        const contentType = String(res.headers?.get?.('content-type') || '');
        const rawText = await res.text().catch(() => '');
        const savedHtml = captureHtmlErrorBody(contentType, rawText, res.status);
        const { code, message } = buildProxyHintMessage(res, fullUrl, contextLabel, contentType, redirectMeta, savedHtml);
        throw new LukerCliHttpError(message, {
            status: res.status || 401,
            code,
            url: gate.redirectedUrl ? formatSafeRedirectTarget(gate.redirectedUrl) : fullUrl,
            rawBodyPath: savedHtml?.path || '',
        });
    }

    async function maybeThrowProxyRejectionError(res, fullUrl, contextLabel, redirectMeta = {}) {
        const gate = detectProxyLoginGate(res, redirectMeta);
        const isProxyStatusHtml = (res.status === 401 || res.status === 403) && gate.isHtml;
        if (!gate.matched && !isProxyStatusHtml) return;
        const contentType = String(res.headers?.get?.('content-type') || '');
        const rawText = await res.text().catch(() => '');
        const savedHtml = captureHtmlErrorBody(contentType, rawText, res.status);
        const ctPart = contentType || 'non-JSON response';
        const redirectPart = gate.redirectedUrl ? `, redirected to ${formatSafeRedirectTarget(gate.redirectedUrl)}` : '';
        const savedNote = formatSavedHtmlNote(savedHtml);
        throw new LukerCliHttpError(
            `HTTP ${res.status} (${fullUrl}) during ${contextLabel}: blocked by reverse-proxy authentication (${ctPart}${redirectPart})${savedNote}.${PROXY_AUTH_HINT}`,
            {
                status: res.status,
                code: 'proxy_auth_required',
                url: gate.redirectedUrl ? formatSafeRedirectTarget(gate.redirectedUrl) : fullUrl,
                rawBodyPath: savedHtml?.path || '',
            },
        );
    }

    async function parseJsonResponseOrThrow(res, fullUrl, contextLabel, redirectMeta = {}) {
        const contentType = String(res.headers?.get?.('content-type') || '');
        const rawText = await res.text();
        try {
            return JSON.parse(rawText);
        } catch {
            const savedHtml = captureHtmlErrorBody(contentType, rawText, res.status);
            const { code, message } = buildProxyHintMessage(res, fullUrl, contextLabel, contentType, redirectMeta, savedHtml);
            const targetUrl = redirectMeta.redirected && redirectMeta.finalUrl
                ? formatSafeRedirectTarget(redirectMeta.finalUrl)
                : ((res.redirected && res.url) ? formatSafeRedirectTarget(res.url) : fullUrl);
            throw new LukerCliHttpError(message, {
                status: res.status,
                code,
                url: targetUrl,
                rawBodyPath: savedHtml?.path || '',
            });
        }
    }

    function assertAuthPrecondition() {
        if (!cleanToken && !isLoopbackUrl(baseUrl)) {
            throw new LukerCliHttpError(
                `Remote Luker server "${baseUrl}" requires a Personal Access Token. Run "luker-cli auth login" or set LUKER_TOKEN.`,
                { status: 401, code: 'token_required', url: baseUrl },
            );
        }
    }

    async function ensureLocalCsrfHandshake({ signal = null, forceRefresh = false } = {}) {
        if (cleanToken) return;
        assertAuthPrecondition();
        if (!forceRefresh && csrfToken) return;

        const targetUrl = `${baseUrl}/csrf-token`;
        // Strip body-specific headers (e.g. Content-Type from `api -H`) on the bodyless CSRF handshake GET
        const headers = buildRequestHeaders({}, {
            includeCookieJar: true,
            omitDefaultHeaders: ['content-type', 'content-length'],
        });
        const { res, finalUrl, redirected } = await fetchSameOrigin(targetUrl, {
            method: 'GET',
            headers,
            ...(signal ? { signal } : {}),
        }, { contextLabel: 'CSRF handshake', captureCookies: true });
        if (!res.ok) {
            await maybeThrowProxyRejectionError(res, targetUrl, 'CSRF handshake', { finalUrl, redirected });
        }
        if (res.status === 401) {
            throw new LukerCliHttpError(
                `Server "${baseUrl}" requires authentication. Create a Personal Access Token in Account -> API Tokens and run "luker-cli auth login".`,
                { status: 401, code: 'auth_required', url: targetUrl },
            );
        }
        if (!res.ok) {
            const contentType = String(res.headers?.get?.('content-type') || '');
            const text = await res.text().catch(() => '');
            const savedHtml = captureHtmlErrorBody(contentType, text, res.status);
            const detail = savedHtml
                ? `received HTML response${formatSavedHtmlNote(savedHtml)}`
                : (text || res.statusText);
            throw new LukerCliHttpError(
                `GET /csrf-token failed with HTTP ${res.status}: ${detail}`,
                { status: res.status, code: 'csrf_handshake_failed', url: targetUrl, rawBodyPath: savedHtml?.path || '' },
            );
        }
        const data = await parseJsonResponseOrThrow(res, targetUrl, 'CSRF handshake', { finalUrl, redirected });
        csrfToken = typeof data?.token === 'string' ? data.token : '';
    }

    async function requestRaw(method, reqPath, {
        body = undefined,
        headers: extraHeaders = {},
        omitDefaultHeaders = null,
        signal = null,
        retryCsrf = true,
    } = {}) {
        assertAuthPrecondition();
        const upperMethod = String(method || 'GET').toUpperCase();
        const normalizedPath = reqPath.startsWith('/') ? reqPath : `/${reqPath}`;
        const fullUrl = `${baseUrl}${normalizedPath}`;

        const needsCsrf = !cleanToken && !['GET', 'HEAD', 'OPTIONS'].includes(upperMethod);
        if (needsCsrf) {
            await ensureLocalCsrfHandshake({ signal });
        }

        const reserved = {};
        if (cleanToken) {
            reserved.Authorization = `Bearer ${cleanToken}`;
        } else if (needsCsrf && csrfToken && csrfToken !== 'disabled') {
            reserved['x-csrf-token'] = csrfToken;
        }
        const headers = buildRequestHeaders(extraHeaders, {
            reserved,
            includeCookieJar: !cleanToken,
            omitDefaultHeaders,
        });

        const { res, finalUrl, redirected } = await fetchSameOrigin(fullUrl, {
            method: upperMethod,
            headers,
            ...(body !== undefined ? { body } : {}),
            ...(signal ? { signal } : {}),
        }, { contextLabel: `${upperMethod} ${normalizedPath}`, captureCookies: !cleanToken });
        recordServerVersion(res);

        // Refresh CSRF once if the server rotated the session cookie
        if (needsCsrf && retryCsrf && res.status === 403) {
            const cloneText = await res.clone().text().catch(() => '');
            if (/csrf/i.test(cloneText)) {
                await ensureLocalCsrfHandshake({ signal, forceRefresh: true });
                return await requestRaw(upperMethod, normalizedPath, {
                    body,
                    headers: extraHeaders,
                    omitDefaultHeaders,
                    signal,
                    retryCsrf: false,
                });
            }
        }

        return { res, fullUrl, finalUrl, redirected };
    }

    async function parseErrorAndThrow(res, fullUrl, { contextLabel = 'request', finalUrl = '', redirected = false } = {}) {
        await maybeThrowProxyRejectionError(res, fullUrl, contextLabel, { finalUrl, redirected });
        const contentType = String(res.headers.get('content-type') || '');
        let payload = null;
        let detail = '';
        let rawBodyPath = '';
        if (contentType.includes('application/json')) {
            try {
                payload = await res.json();
            } catch {
                payload = null;
            }
            if (payload && typeof payload === 'object') {
                const errCode = typeof payload.error === 'string' ? payload.error : '';
                const msg = typeof payload.message === 'string' ? payload.message : '';
                detail = errCode && msg && errCode !== msg
                    ? `${errCode}: ${msg}`
                    : (msg || errCode || JSON.stringify(payload));
            }
        } else {
            const rawText = await res.text().catch(() => '');
            const savedHtml = captureHtmlErrorBody(contentType, rawText, res.status);
            if (savedHtml) {
                rawBodyPath = savedHtml.path || '';
                detail = `received HTML response${formatSavedHtmlNote(savedHtml)}`;
            } else {
                detail = rawText.trim();
            }
        }

        if (res.status === 403 && !cleanToken && !detail) {
            detail = 'Access denied. If user accounts are enabled on this Luker server, authenticate with a Personal Access Token ("luker-cli auth login" or LUKER_TOKEN).';
        }
        const message = detail ? `HTTP ${res.status} (${fullUrl}): ${detail}` : `HTTP ${res.status} (${fullUrl})`;
        const code = typeof payload?.error === 'string' ? payload.error : `http_${res.status}`;
        throw new LukerCliHttpError(message, {
            status: res.status,
            code,
            payload,
            url: fullUrl,
            rawBodyPath,
        });
    }

    async function requestJson(method, reqPath, { jsonBody = undefined, headers = {}, signal = null } = {}) {
        const reqHeaders = { ...headers };
        let body;
        if (jsonBody !== undefined) {
            reqHeaders['Content-Type'] = 'application/json';
            body = JSON.stringify(jsonBody);
        }
        const contextLabel = `${method} ${reqPath}`;
        const { res, fullUrl, finalUrl, redirected } = await requestRaw(method, reqPath, { body, headers: reqHeaders, signal });
        if (!res.ok) {
            await parseErrorAndThrow(res, fullUrl, { contextLabel, finalUrl, redirected });
        }
        if (res.status === 204) {
            return { ok: true };
        }
        await assertNotProxyLoginGate(res, fullUrl, contextLabel, { finalUrl, redirected });
        const contentType = String(res.headers.get('content-type') || '');
        if (contentType.includes('application/json')) {
            return await parseJsonResponseOrThrow(res, fullUrl, contextLabel, { finalUrl, redirected });
        }
        if (contentType.includes('text/html')) {
            const rawText = await res.text().catch(() => '');
            const savedHtml = captureHtmlErrorBody(contentType, rawText, res.status);
            const { code, message } = buildProxyHintMessage(res, fullUrl, contextLabel, contentType, { finalUrl, redirected }, savedHtml);
            throw new LukerCliHttpError(message, { status: res.status, code, url: fullUrl, rawBodyPath: savedHtml?.path || '' });
        }
        return await res.text();
    }

    function scopedPayload(extra = {}, opts = {}) {
        const sid = opts.sessionId !== undefined ? opts.sessionId : defaultSessionId;
        const tid = opts.turnId ? String(opts.turnId).trim() : null;
        const tab = opts.tabId !== undefined ? opts.tabId : defaultTabId;
        const src = opts.source !== undefined ? opts.source : defaultSource;
        return {
            ...(sid ? { sessionId: sid } : {}),
            ...(tid ? { turnId: tid } : {}),
            ...(tab ? { tabId: tab } : {}),
            ...(src ? { source: src } : {}),
            ...extra,
        };
    }

    // ────────────────────────── VFS Primitives ──────────────────────────

    async function stat(vfsPath, opts = {}) {
        return await requestJson('POST', '/api/ai/vfs/stat', {
            jsonBody: scopedPayload({ path: vfsPath }, opts),
            signal: opts.signal,
        });
    }

    async function list(vfsPath = '/', { recursive = false, ...opts } = {}) {
        return await requestJson('POST', '/api/ai/vfs/list', {
            jsonBody: scopedPayload({ path: vfsPath, recursive: Boolean(recursive) }, opts),
            signal: opts.signal,
        });
    }

    async function read(vfsPath, { offset, limit, ...opts } = {}) {
        return await requestJson('POST', '/api/ai/vfs/read', {
            jsonBody: scopedPayload({
                path: vfsPath,
                ...(offset !== undefined ? { offset } : {}),
                ...(limit !== undefined ? { limit } : {}),
            }, opts),
            signal: opts.signal,
        });
    }

    async function readRaw(vfsPath, opts = {}) {
        const params = new URLSearchParams({ path: vfsPath });
        const sid = opts.sessionId !== undefined ? opts.sessionId : defaultSessionId;
        const tid = opts.turnId ? String(opts.turnId).trim() : null;
        const tab = opts.tabId !== undefined ? opts.tabId : defaultTabId;
        if (sid) params.set('sessionId', sid);
        if (tid) params.set('turnId', tid);
        if (tab) params.set('tabId', tab);

        const { res, fullUrl, finalUrl, redirected } = await requestRaw('GET', `/api/ai/vfs/raw?${params.toString()}`, {
            signal: opts.signal,
        });
        if (!res.ok) {
            await parseErrorAndThrow(res, fullUrl, { contextLabel: `VFS read ${vfsPath}`, finalUrl, redirected });
        }
        await assertNotProxyLoginGate(res, fullUrl, `VFS read ${vfsPath}`, { finalUrl, redirected });
        const arrayBuf = await res.arrayBuffer();
        return {
            path: decodeURIComponent(res.headers.get('x-luker-vfs-path') || vfsPath),
            mime: res.headers.get('content-type') || 'application/octet-stream',
            buffer: Buffer.from(arrayBuf),
        };
    }

    async function write(vfsPath, content, { delete: isDelete = false, recursive = false, force = false, ...opts } = {}) {
        return await requestJson('POST', '/api/ai/vfs/write', {
            jsonBody: scopedPayload({
                path: vfsPath,
                ...(isDelete ? { delete: true, recursive: Boolean(recursive), force: Boolean(force) } : { content }),
            }, opts),
            signal: opts.signal,
        });
    }

    async function writeRaw(vfsPath, buffer, opts = {}) {
        const params = new URLSearchParams({ path: vfsPath });
        const sid = opts.sessionId !== undefined ? opts.sessionId : defaultSessionId;
        const tid = opts.turnId ? String(opts.turnId).trim() : null;
        const tab = opts.tabId !== undefined ? opts.tabId : defaultTabId;
        const src = opts.source !== undefined ? opts.source : defaultSource;
        if (sid) params.set('sessionId', sid);
        if (tid) params.set('turnId', tid);
        if (tab) params.set('tabId', tab);
        if (src) params.set('source', src);

        const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
        const { res, fullUrl, finalUrl, redirected } = await requestRaw('PUT', `/api/ai/vfs/raw?${params.toString()}`, {
            body,
            headers: {
                'Content-Type': 'application/octet-stream',
                ...(src ? { 'x-luker-source': src } : {}),
            },
            signal: opts.signal,
        });
        if (!res.ok) {
            await parseErrorAndThrow(res, fullUrl, { contextLabel: `VFS write ${vfsPath}`, finalUrl, redirected });
        }
        await assertNotProxyLoginGate(res, fullUrl, `VFS write ${vfsPath}`, { finalUrl, redirected });
        return await parseJsonResponseOrThrow(res, fullUrl, `VFS write ${vfsPath}`, { finalUrl, redirected });
    }

    async function edit(vfsPath, { old_string, new_string, replace_all = false, edits, ...opts } = {}) {
        return await requestJson('POST', '/api/ai/vfs/edit', {
            jsonBody: scopedPayload({
                path: vfsPath,
                ...(Array.isArray(edits) && edits.length > 0
                    ? { edits }
                    : { old_string, new_string, replace_all: Boolean(replace_all) }),
            }, opts),
            signal: opts.signal,
        });
    }

    async function rm(vfsPath, { recursive = false, force = false, ...opts } = {}) {
        return await requestJson('POST', '/api/ai/vfs/rm', {
            jsonBody: scopedPayload({ path: vfsPath, recursive: Boolean(recursive), force: Boolean(force) }, opts),
            signal: opts.signal,
        });
    }

    async function mv(src, dest, opts = {}) {
        return await requestJson('POST', '/api/ai/vfs/mv', {
            jsonBody: scopedPayload({ src, dest }, opts),
            signal: opts.signal,
        });
    }

    async function mkdir(vfsPath, { recursive = false, ...opts } = {}) {
        return await requestJson('POST', '/api/ai/vfs/mkdir', {
            jsonBody: scopedPayload({ path: vfsPath, recursive: Boolean(recursive) }, opts),
            signal: opts.signal,
        });
    }

    async function bash(command, { cwd = '/', callId, spill, ...opts } = {}) {
        const effectiveSource = opts.source !== undefined ? opts.source : defaultSource;
        const resolvedSpill = typeof spill === 'boolean' ? spill : effectiveSource !== 'cli';
        return await requestJson('POST', '/api/ai/vfs/bash', {
            jsonBody: scopedPayload({
                command,
                cwd,
                spill: resolvedSpill,
                ...(callId ? { callId } : {}),
            }, opts),
            signal: opts.signal,
        });
    }

    // ────────────────────────── Turns / Undo ──────────────────────────

    async function beginTurn(turnId, opts = {}) {
        const resolvedTurnId = turnId && String(turnId).trim()
            ? String(turnId).trim()
            : `${defaultSource === 'mcp' ? 'mcp' : 'cli'}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
        return await requestJson('POST', '/api/ai/turns/begin', {
            jsonBody: scopedPayload({ turnId: resolvedTurnId }, { ...opts, turnId: resolvedTurnId }),
            signal: opts.signal,
        });
    }

    async function listTurns(opts = {}) {
        return await requestJson('GET', '/api/ai/turns', { signal: opts.signal });
    }

    async function getTurnSummary(turnId, opts = {}) {
        const cleanId = String(turnId || '').trim();
        if (!cleanId) {
            throw new Error('turnId is required for getTurnSummary');
        }
        return await requestJson('GET', `/api/ai/turns/${encodeURIComponent(cleanId)}`, { signal: opts.signal });
    }

    async function finalizeTurn(turnId, opts = {}) {
        const cleanId = String(turnId || '').trim();
        if (!cleanId) {
            throw new Error('turnId is required for finalizeTurn');
        }
        return await requestJson('POST', '/api/ai/turns/finalize', {
            jsonBody: scopedPayload({ turnId: cleanId }, { ...opts, turnId: cleanId }),
            signal: opts.signal,
        });
    }

    async function revertTurn(turnId, { resourceIds, ...opts } = {}) {
        const cleanId = String(turnId || '').trim();
        if (!cleanId) {
            throw new Error('turnId is required for revertTurn');
        }
        return await requestJson('POST', '/api/ai/turns/revert', {
            jsonBody: scopedPayload({
                turnId: cleanId,
                ...(Array.isArray(resourceIds) && resourceIds.length > 0 ? { resourceIds } : {}),
            }, { ...opts, turnId: null }),
            signal: opts.signal,
        });
    }

    // ────────────────────────── Page & Generic REST ──────────────────────────

    async function pageAction(action, params = {}, opts = {}) {
        return await requestJson('POST', '/api/ai/page/action', {
            jsonBody: scopedPayload({ action, params }, { ...opts, turnId: null }),
            signal: opts.signal,
        });
    }

    async function api(method, apiPath, { body, headers = {}, signal = null, rawResponse = false } = {}) {
        const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
        const reqHeaders = { ...headers };
        let reqBody = body;
        const isFormData = body instanceof FormData;
        if (body !== undefined && body !== null && typeof body === 'object' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array) && !isFormData) {
            if (!hasHeader(defaultHeaders, 'content-type') && !hasHeader(reqHeaders, 'content-type')) {
                reqHeaders['Content-Type'] = 'application/json';
            }
            reqBody = JSON.stringify(body);
        }
        const contextLabel = `${String(method || 'GET').toUpperCase()} ${normalizedPath}`;
        const { res, fullUrl, finalUrl, redirected } = await requestRaw(method, normalizedPath, {
            body: reqBody,
            headers: reqHeaders,
            // Do not let a default Content-Type override FormData's generated multipart boundary
            omitDefaultHeaders: isFormData ? ['content-type', 'content-length'] : null,
            signal,
        });
        if (!res.ok) {
            await parseErrorAndThrow(res, fullUrl, { contextLabel, finalUrl, redirected });
        }
        await assertNotProxyLoginGate(res, fullUrl, contextLabel, { finalUrl, redirected });
        if (rawResponse) {
            const buf = Buffer.from(await res.arrayBuffer());
            return {
                status: res.status,
                contentType: res.headers.get('content-type') || 'application/octet-stream',
                headers: Object.fromEntries(res.headers.entries()),
                buffer: buf,
            };
        }
        if (res.status === 204) {
            return { ok: true, status: 204 };
        }
        const contentType = String(res.headers.get('content-type') || '');
        if (contentType.includes('application/json')) {
            return await parseJsonResponseOrThrow(res, fullUrl, contextLabel, { finalUrl, redirected });
        }
        return await res.text();
    }

    // ────────────────────────── Deterministic Thin Helpers ──────────────────────────

    async function getEnv(opts = {}) {
        const raw = await readRaw('/env.json', opts);
        const text = raw.buffer.toString('utf8');
        try {
            return JSON.parse(text);
        } catch {
            const savedHtml = captureHtmlErrorBody(raw.mime, text, 502);
            const looksHtml = Boolean(savedHtml) || isHtmlResponse(raw.mime, text);
            const hint = looksHtml ? PROXY_AUTH_HINT : '';
            const savedNote = formatSavedHtmlNote(savedHtml);
            throw new LukerCliHttpError(
                `Expected JSON from /env.json, but received ${raw.mime || 'non-JSON'}${savedNote}.${hint}`,
                {
                    status: 502,
                    code: looksHtml ? 'proxy_auth_required' : 'invalid_json_response',
                    url: `${baseUrl}/api/ai/vfs/raw?path=%2Fenv.json`,
                    rawBodyPath: savedHtml?.path || '',
                },
            );
        }
    }

    async function listSkills({ scope = 'all', ...opts } = {}) {
        const raw = await readRaw('/skills/index.json', opts);
        const parsed = JSON.parse(raw.buffer.toString('utf8'));
        const all = Array.isArray(parsed?.skills) ? parsed.skills : [];
        if (!scope || scope === 'all') {
            return all;
        }
        return all.filter((s) => s.scope === scope || String(s.scope || '').startsWith(`${scope}/`));
    }

    async function readSkill(name, refFile = '', opts = {}) {
        const all = await listSkills(opts);
        const cleanName = String(name || '').trim();
        const matches = all.filter((s) => s.name === cleanName || `${s.scope}/${s.name}` === cleanName || (s.extension && `${s.extension}/${s.name}` === cleanName));
        if (matches.length === 0) {
            throw new LukerCliHttpError(`Skill not found: "${cleanName}"`, { status: 404, code: 'skill_not_found' });
        }
        // Prefer workbench > extension > global > others when ambiguous
        const rank = (s) => (s.scope === 'workbench' ? 0 : (s.scope === 'extension' ? 1 : (s.scope === 'global' ? 2 : 3)));
        matches.sort((a, b) => rank(a) - rank(b));
        const picked = matches[0];
        const cleanRef = String(refFile || '').trim().replace(/^\/+/, '');
        let targetPath = picked.path;
        if (cleanRef) {
            const direct = `${picked.dir}/${cleanRef}`;
            if (Array.isArray(picked.files) && picked.files.includes(cleanRef)) {
                targetPath = direct;
            } else if (Array.isArray(picked.files) && picked.files.includes(`references/${cleanRef}`)) {
                targetPath = `${picked.dir}/references/${cleanRef}`;
            } else {
                targetPath = direct;
            }
        }
        const raw = await readRaw(targetPath, opts);
        return {
            skill: picked,
            path: targetPath,
            content: raw.buffer.toString('utf8'),
        };
    }

    async function searchSkills(query, opts = {}) {
        const q = String(query || '').trim();
        if (!q) {
            throw new Error('Search query must be non-empty');
        }
        const cmd = `rg -i -F --json -- ${shellSingleQuote(q)} /skills`;
        const res = await bash(cmd, { cwd: '/', spill: false, signal: opts.signal });
        if (res.exitCode !== 0 && res.exitCode !== 1) {
            throw new Error(`Skill search failed (exit ${res.exitCode}): ${(res.stderr || '').trim() || 'unknown error'}`);
        }
        let rawOutput = String(res.stdout || '');
        if (typeof res.spilledPath === 'string' && res.spilledPath.trim()) {
            try {
                const spilled = await readRaw(res.spilledPath, { signal: opts.signal });
                rawOutput = spilled.buffer.toString('utf8');
            } finally {
                await rm(res.spilledPath, { force: true, signal: opts.signal }).catch(() => {});
            }
        }
        const hits = [];
        const lines = rawOutput.split('\n');
        for (const rawLine of lines) {
            if (!rawLine.trim()) continue;
            let event;
            try {
                event = JSON.parse(rawLine);
            } catch {
                continue;
            }
            if (event?.type !== 'match') continue;
            const filePath = String(event?.data?.path?.text || '');
            if (!filePath || filePath === '/skills/index.json') continue;
            const meta = parseSkillPathMeta(filePath);
            const rawText = String(event?.data?.lines?.text ?? '').replace(/\r?\n$/, '');
            hits.push({
                skill: meta.skill,
                scope: meta.scope,
                ...(meta.extension ? { extension: meta.extension } : {}),
                path: filePath,
                line: Number(event?.data?.line_number) || 1,
                text: rawText,
            });
        }
        return hits;
    }

    async function whoami(opts = {}) {
        return await requestJson('GET', '/api/users/me', { signal: opts.signal });
    }

    async function listTokens(opts = {}) {
        return await requestJson('GET', '/api/users/tokens', { signal: opts.signal });
    }

    async function createToken({ label, expiresInDays = null }, opts = {}) {
        return await requestJson('POST', '/api/users/tokens', {
            jsonBody: { label, expiresInDays },
            signal: opts.signal,
        });
    }

    async function revokeToken(id, opts = {}) {
        return await requestJson('DELETE', `/api/users/tokens/${encodeURIComponent(id)}`, { signal: opts.signal });
    }

    function assertSameOriginOAuthUrl(rawUrl, fieldName, sourceUrl) {
        if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
            throw new LukerCliHttpError(
                `OAuth metadata missing required "${fieldName}"`,
                { status: 502, code: 'oauth_discovery_invalid', url: sourceUrl },
            );
        }
        let parsed;
        let expected;
        try {
            parsed = new URL(rawUrl);
            expected = new URL(baseUrl);
        } catch {
            throw new LukerCliHttpError(
                `OAuth metadata returned invalid URL for "${fieldName}": ${rawUrl}`,
                { status: 502, code: 'oauth_discovery_invalid', url: sourceUrl },
            );
        }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== expected.origin) {
            throw new LukerCliHttpError(
                `OAuth metadata "${fieldName}" origin (${parsed.origin}) does not match configured Luker server (${expected.origin})`,
                { status: 502, code: 'oauth_discovery_origin_mismatch', url: sourceUrl },
            );
        }
        return parsed.toString();
    }

    /**
     * Discover RFC 8414 OAuth 2.0 Authorization Server Metadata and verify
     * RFC 8414 Section 3.3 same-origin binding against `baseUrl`.
     *
     * @param {{ signal?: AbortSignal | null }} [opts]
     */
    async function discoverOAuthServer(opts = {}) {
        const metadataUrl = `${baseUrl}/.well-known/oauth-authorization-server`;
        const { res, finalUrl, redirected } = await fetchSameOrigin(metadataUrl, {
            method: 'GET',
            headers: buildRequestHeaders({ Accept: 'application/json' }),
            ...(opts.signal ? { signal: opts.signal } : {}),
        }, { contextLabel: 'OAuth discovery' });
        if (!res.ok) {
            await maybeThrowProxyRejectionError(res, metadataUrl, 'OAuth discovery', { finalUrl, redirected });
            const contentType = String(res.headers?.get?.('content-type') || '');
            const text = await res.text().catch(() => '');
            const savedHtml = captureHtmlErrorBody(contentType, text, res.status);
            const detail = savedHtml
                ? `received HTML response${formatSavedHtmlNote(savedHtml)}`
                : (text || res.statusText);
            const hint = res.status === 404
                ? ' Check --url and verify the target Luker server supports RFC 8414/8628 device authorization.'
                : '';
            throw new LukerCliHttpError(
                `OAuth discovery failed at ${metadataUrl} (HTTP ${res.status}): ${detail}.${hint}`,
                { status: res.status, code: 'oauth_discovery_failed', url: metadataUrl, rawBodyPath: savedHtml?.path || '' },
            );
        }
        await assertNotProxyLoginGate(res, metadataUrl, 'OAuth discovery', { finalUrl, redirected });
        const meta = await parseJsonResponseOrThrow(res, metadataUrl, 'OAuth discovery', { finalUrl, redirected });
        const deviceAuthorizationEndpoint = assertSameOriginOAuthUrl(
            meta?.device_authorization_endpoint,
            'device_authorization_endpoint',
            metadataUrl,
        );
        const tokenEndpoint = assertSameOriginOAuthUrl(
            meta?.token_endpoint,
            'token_endpoint',
            metadataUrl,
        );
        return {
            ...meta,
            device_authorization_endpoint: deviceAuthorizationEndpoint,
            token_endpoint: tokenEndpoint,
        };
    }

    /**
     * Start an RFC 8628 OAuth 2.0 Device Authorization request using standard
     * `application/x-www-form-urlencoded` encoding.
     *
     * @param {{
     *   clientId?: string,
     *   clientName?: string,
     *   scope?: string,
     *   label?: string,
     *   expiresInDays?: number | null,
     *   signal?: AbortSignal | null,
     * }} [opts]
     */
    async function startDeviceAuth({
        clientId = 'luker-cli',
        clientName = '',
        scope = 'full',
        label = '',
        expiresInDays = null,
        signal = null,
    } = {}) {
        const meta = await discoverOAuthServer({ signal });
        const authorizeUrl = meta.device_authorization_endpoint;

        const form = new URLSearchParams();
        form.set('client_id', String(clientId || 'luker-cli'));
        if (clientName) form.set('client_name', String(clientName));
        if (scope) form.set('scope', String(scope));
        if (label) form.set('label', String(label));
        if (expiresInDays !== null && expiresInDays !== undefined) {
            form.set('expires_in_days', String(expiresInDays));
        }

        const { res, finalUrl, redirected } = await fetchSameOrigin(authorizeUrl, {
            method: 'POST',
            headers: buildRequestHeaders({
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            }),
            body: form.toString(),
            ...(signal ? { signal } : {}),
        }, { contextLabel: 'Device authorization start' });
        if (!res.ok) {
            await maybeThrowProxyRejectionError(res, authorizeUrl, 'Device authorization start', { finalUrl, redirected });
        } else {
            await assertNotProxyLoginGate(res, authorizeUrl, 'Device authorization start', { finalUrl, redirected });
        }
        const contentType = String(res.headers.get('content-type') || '');
        const rawText = await res.text().catch(() => '');
        let data = null;
        try {
            data = rawText ? JSON.parse(rawText) : null;
        } catch {
            data = null;
        }
        if (!res.ok || !data?.device_code || !data?.user_code) {
            const savedHtml = data === null ? captureHtmlErrorBody(contentType, rawText, res.status) : null;
            if (res.ok && data === null) {
                const { code, message } = buildProxyHintMessage(res, authorizeUrl, 'Device authorization start', contentType, { finalUrl, redirected }, savedHtml);
                throw new LukerCliHttpError(message, { status: res.status, code, url: authorizeUrl, rawBodyPath: savedHtml?.path || '' });
            }
            const detail = savedHtml
                ? `received HTML response${formatSavedHtmlNote(savedHtml)}`
                : (data?.error_description || data?.error || rawText.trim() || res.statusText || 'Unknown error');
            throw new LukerCliHttpError(
                `Device authorization start failed (HTTP ${res.status}): ${detail}`,
                { status: res.status, code: data?.error || 'device_auth_start_failed', payload: data, url: authorizeUrl, rawBodyPath: savedHtml?.path || '' },
            );
        }
        const verificationUri = assertSameOriginOAuthUrl(data.verification_uri, 'verification_uri', authorizeUrl);
        const verificationUriComplete = data.verification_uri_complete
            ? assertSameOriginOAuthUrl(data.verification_uri_complete, 'verification_uri_complete', authorizeUrl)
            : verificationUri;
        return {
            ...data,
            verification_uri: verificationUri,
            verification_uri_complete: verificationUriComplete,
            client_id: String(clientId || 'luker-cli'),
            token_endpoint: meta.token_endpoint,
        };
    }

    /**
     * Poll the RFC 8628 Device Access Token endpoint once.
     *
     * @param {{
     *   deviceCode: string,
     *   clientId?: string,
     *   tokenEndpoint?: string,
     *   signal?: AbortSignal | null,
     * }} params
     */
    async function pollDeviceAuthOnce({
        deviceCode,
        clientId = 'luker-cli',
        tokenEndpoint = '',
        signal = null,
    }) {
        const targetUrl = tokenEndpoint
            ? assertSameOriginOAuthUrl(tokenEndpoint, 'token_endpoint', baseUrl)
            : `${baseUrl}/api/users/device-auth/token`;
        const form = new URLSearchParams();
        form.set('grant_type', 'urn:ietf:params:oauth:grant-type:device_code');
        form.set('device_code', String(deviceCode || ''));
        if (clientId) {
            form.set('client_id', String(clientId));
        }

        const { res, finalUrl, redirected } = await fetchSameOrigin(targetUrl, {
            method: 'POST',
            headers: buildRequestHeaders({
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json',
            }),
            body: form.toString(),
            ...(signal ? { signal } : {}),
        }, { contextLabel: 'Device token polling' });
        if (!res.ok) {
            await maybeThrowProxyRejectionError(res, targetUrl, 'Device token polling', { finalUrl, redirected });
        } else {
            await assertNotProxyLoginGate(res, targetUrl, 'Device token polling', { finalUrl, redirected });
        }
        const contentType = String(res.headers.get('content-type') || '');
        const rawText = await res.text().catch(() => '');
        let data = null;
        try {
            data = rawText ? JSON.parse(rawText) : null;
        } catch {
            data = null;
        }
        if (res.ok && data === null) {
            const savedHtml = captureHtmlErrorBody(contentType, rawText, res.status);
            const { code, message } = buildProxyHintMessage(res, targetUrl, 'Device token polling', contentType, { finalUrl, redirected }, savedHtml);
            throw new LukerCliHttpError(message, { status: res.status, code, url: targetUrl, rawBodyPath: savedHtml?.path || '' });
        }
        if (res.ok && data?.access_token) {
            return { status: 'approved', ...data };
        }
        const errCode = String(data?.error || '');
        if (errCode === 'authorization_pending') {
            return { status: 'pending', error_description: data?.error_description || '' };
        }
        if (errCode === 'slow_down') {
            return {
                status: 'slow_down',
                interval: Number.isFinite(Number(data?.interval)) ? Number(data.interval) : null,
                error_description: data?.error_description || '',
            };
        }
        if (errCode === 'access_denied') {
            return { status: 'denied', error_description: data?.error_description || 'Authorization denied by user.' };
        }
        if (errCode === 'expired_token') {
            return { status: 'expired', error_description: data?.error_description || 'Device authorization code expired.' };
        }
        const savedHtml = data === null ? captureHtmlErrorBody(contentType, rawText, res.status) : null;
        const detail = savedHtml
            ? `received HTML response${formatSavedHtmlNote(savedHtml)}`
            : (data?.error_description || data?.error || rawText.trim() || res.statusText);
        throw new LukerCliHttpError(
            `Device token polling failed (HTTP ${res.status}): ${detail}`,
            { status: res.status, code: errCode || 'device_auth_poll_failed', payload: data, url: targetUrl, rawBodyPath: savedHtml?.path || '' },
        );
    }

    return {
        baseUrl,
        hasToken: Boolean(cleanToken),
        stat,
        list,
        read,
        readRaw,
        write,
        writeRaw,
        edit,
        rm,
        mv,
        mkdir,
        bash,
        beginTurn,
        listTurns,
        getTurnSummary,
        finalizeTurn,
        revertTurn,
        pageAction,
        api,
        getEnv,
        listSkills,
        readSkill,
        searchSkills,
        whoami,
        listTokens,
        createToken,
        revokeToken,
        discoverOAuthServer,
        startDeviceAuth,
        pollDeviceAuthOnce,
        getObservedServerVersion: () => observedServerVersion,
    };
}
